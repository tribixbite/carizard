/**
 * Toyota Sienna (2021+) exterior paints: maps the free text dealers and sites put in a listing
 * ("Blueprint   8X8", "Wind Chill Prl", "Pearl", "BLUE") to Toyota's paint and a colour family,
 * so colour counts and the price model group by real paint instead of by spelling. The paints come
 * from sienna-reference.json (one entry per Toyota paint code; white 040 was renamed Super White →
 * White → Ice Cap and counts as one paint, named by its latest name).
 */
import { PAINTS } from "./reference.ts";

export type ColourFamily = "green" | "blue" | "gray" | "silver" | "white" | "black" | "red" | "bronze" | "beige" | "other";

export interface Paint { name: string; family: ColourFamily; code: string | null }

/** Words that name a colour, not a paint ("White" alone may be any white). */
const GENERIC_WORDS = new Set(["white", "black", "blue", "green", "gray", "grey", "silver", "red", "bronze", "brown", "beige", "gold", "pearl"]);
/** Spellings seen in listings that the name-based patterns miss (dealer abbreviations, short forms). */
const EXTRA_ALIASES: Record<string, RegExp> = { "Ruby Flare Pearl": /\bruby\b/i, "Ice Cap": /^\s*ice\s*$/i, "Celestial Silver Metallic": /\bcelestial\b/i };

const words = (s: string): string[] => s.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean);
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Pattern for one paint name: its first word when that's distinctive ("Cypress", "Predawn"),
 * else its first two words ("Super White", "Ice Cap"); null for a bare colour word ("White").
 */
function namePattern(name: string): string | null {
  const w = words(name);
  if (!w.length || (w.length === 1 && GENERIC_WORDS.has(w[0]))) return null;
  return w[0].length >= 5 && !GENERIC_WORDS.has(w[0]) && w[0] !== "super" ? `\\b${escape(w[0])}\\b` : `\\b${w.slice(0, 2).map(escape).join("\\s*")}\\b`;
}

/** Toyota paints seen on 2021+ Siennas, one per paint code, with patterns for their names and code. */
export const SIENNA_PAINTS: (Paint & { aliases: string[]; match: RegExp })[] = (() => {
  const byCode = new Map<string, typeof PAINTS>();
  for (const p of PAINTS) byCode.set(p.code ?? p.name, [...(byCode.get(p.code ?? p.name) ?? []), p]);
  return [...byCode.values()].map((group) => {
    const latest = [...group].sort((a, b) => Math.max(...b.years) - Math.max(...a.years))[0];
    const pats = group.map((p) => namePattern(p.name)).filter((x): x is string => Boolean(x));
    if (latest.code) pats.push(`\\b${escape(latest.code)}\\b`);
    const extra = EXTRA_ALIASES[latest.name];
    const source = [...pats, ...(extra ? [extra.source] : [])].join("|");
    return {
      name: latest.name, family: latest.family as ColourFamily, code: latest.code, aliases: group.map((p) => p.name),
      match: new RegExp(source, "i"),
    };
  });
})();

/** cars.com's generic colour slugs (and plain colour words) as families. */
const GENERIC: Record<string, ColourFamily> = {
  green: "green", blue: "blue", gray: "gray", grey: "gray", silver: "silver", white: "white", black: "black",
  red: "red", brown: "bronze", bronze: "bronze", gold: "beige", beige: "beige", tan: "beige",
};

const title = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/**
 * Toyota's paint for a listing's paint text and generic colour. Text naming no Toyota paint
 * ("Blue", "Pearl", null) becomes "<Generic> (not named)" in the generic colour's family; a bare
 * "Pearl" on a white car is Wind Chill Pearl and on a red one Ruby Flare Pearl, the only pearls
 * since 2022 (Blizzard Pearl was 2021 only).
 */
export function canonicalPaint(raw: string | null | undefined, generic: string | null | undefined): Paint {
  const text = (raw ?? "").trim();
  const gen = (generic ?? "").toLowerCase().trim();
  for (const p of SIENNA_PAINTS) if (p.match.test(text) || (gen && p.match.test(gen))) return { name: p.name, family: p.family, code: p.code };
  const fam = GENERIC[gen] ?? GENERIC[text.toLowerCase().replace(/[^a-z]/g, "")] ?? "other";
  if (/pearl/i.test(text) && fam === "white") return { name: "Wind Chill Pearl", family: "white", code: "089" };
  if (/pearl/i.test(text) && fam === "red") return { name: "Ruby Flare Pearl", family: "red", code: "3T3" };
  return { name: `${title(gen || text || "unknown")} (not named)`, family: fam, code: null };
}
