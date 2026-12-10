/**
 * Toyota Sienna (2021+) reference data: grades, standard equipment, packages, prices and paints by
 * model year, from watch/sienna-reference.json (compiled 2026-12-08 from Toyota's dealer source
 * books 2021–2025, pressroom releases and price lists; 2026–27 partly from listings, see the
 * file's notes and meta.sources). Answers "what does a {year, grade, drive} Sienna have" for the
 * watcher, and renders SIENNA-FEATURES.md (`env -u BUN_BINARY_PATH bun watch/reference.ts --doc`).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import ref from "./sienna-reference.json";

export interface RefPackage { name: string; priceUsd: number | null; contents: string[]; note?: string }
export interface RefTrim {
  drivetrain: string[]; seats: number[]; msrpBaseUsd: number | null; msrpByDriveUsd?: Record<string, number | null>;
  priceNote?: string; standard: string[]; packages: RefPackage[];
}
export interface RefPaint {
  name: string; code: string | null; family: string; years: number[]; trims?: string[];
  trimsByYear?: Record<string, string[] | null>; extraCostUsd: number | null; notes?: string;
}

const TRIMS = ref.trims as unknown as Record<string, Record<string, RefTrim>>;
export const PAINTS = ref.paints as unknown as RefPaint[];
const YEAR_CHANGES = ref.yearChanges as unknown as Record<string, string[]>;

/** The reference's grade name for a free-text trim ("XLE Woodland Edition" → "Woodland Edition"). */
export function refGrade(year: number, trim: string): string | null {
  const grades = Object.keys(TRIMS[String(year)] ?? {});
  const t = trim.toLowerCase();
  const pick = (re: RegExp): string | null => grades.find((g) => re.test(g.toLowerCase())) ?? null;
  if (/25th/.test(t)) return pick(/25th/);
  if (/woodland/.test(t)) return pick(/woodland/);
  if (/platinum/.test(t)) return pick(/platinum/);
  if (/limited/.test(t)) return pick(/limited/);
  if (/\bxse\b/.test(t)) return pick(/^xse/);
  if (/\bxle\b/.test(t)) return pick(/^xle/);
  if (/\ble\b/.test(t)) return pick(/^le/);
  return null;
}

/**
 * VIN position 4 marks a "Plus" package on LE (B), XLE (J) and XSE (D) through 2025 (Toyota's
 * Part 565 filings; see sienna-reference.json vinDecoding). Returns the package or null.
 */
export function vinPackage(vin: string, year: number, grade: string | null): RefPackage | null {
  const code = vin[3];
  if (!grade || !/[BJD]/.test(code)) return null;
  return TRIMS[String(year)]?.[grade]?.packages.find((p) => /plus/i.test(p.name)) ?? null;
}

export interface Equipment {
  year: number; grade: string | null; msrpNew: number | null; standard: string[];
  /** Packages the VIN itself shows (position 4). */
  vinPackages: string[];
  /** Packages a car of this year and grade could have; only a build sheet says which it has. */
  available: string[];
}

/** What a Sienna of this year, trim and drivetrain has as standard, and what it may have. */
export function equipmentFor(vin: string, year: number, trim: string, awd: boolean | null): Equipment {
  const grade = refGrade(year, trim);
  const t = grade ? TRIMS[String(year)]?.[grade] : undefined;
  const drive = awd == null ? null : awd ? "AWD" : "FWD";
  const msrpNew = t ? (drive ? t.msrpByDriveUsd?.[drive] ?? null : null) ?? t.msrpBaseUsd : null;
  const plus = vinPackage(vin, year, grade);
  return {
    year, grade, msrpNew, standard: t?.standard ?? [],
    vinPackages: plus ? [plus.name] : [],
    available: (t?.packages ?? []).filter((p) => p !== plus).map((p) => `${p.name}${p.priceUsd ? ` ($${p.priceUsd.toLocaleString("en-US")})` : ""}`),
  };
}

/** Paints offered for a year and grade (null when the reference doesn't know the grades that year). */
export function paintsFor(year: number, grade: string): RefPaint[] | null {
  const known = PAINTS.some((p) => p.trimsByYear?.[String(year)] != null);
  if (!known) return null;
  return PAINTS.filter((p) => p.trimsByYear?.[String(year)]?.includes(grade));
}

// ---------------------------------------------------------------- SIENNA-FEATURES.md

const esc = (s: string): string => s.replace(/\|/g, "\\|");

/** The reference as a markdown document: paints by year and grade, then each year's grades. */
export function renderDoc(): string {
  const years = Object.keys(TRIMS).sort();
  const out: string[] = [
    "# Toyota Sienna 2021+ features, packages and paints by year and grade", "",
    `Generated from \`watch/sienna-reference.json\` (compiled ${ref.meta.generated}) by \`watch/reference.ts --doc\`; don't edit by hand. Sources are listed at the end. 2026–2027 details are partly from listings (marked in the notes); "?" = not confirmed.`, "",
    "## Paints", "",
    "Cypress is the only green and Blueprint the only blue in every year. White code 040 was renamed Super White (2021) → White (2022) → Ice Cap (2023+).", "",
    `| Paint | Code | Family | Extra cost | ${years.join(" | ")} |`, `|---|---|---|---|${years.map(() => "---").join("|")}|`,
    ...PAINTS.map((p) => `| ${esc(p.name)} | ${p.code ?? "?"} | ${p.family} | ${p.extraCostUsd ? `$${p.extraCostUsd}` : ""} | ${years.map((y) => {
      if (!p.years.includes(Number(y))) return "";
      const g = p.trimsByYear?.[y];
      return g ? esc(g.map((x) => x.replace(" Edition", "").replace("25th Anniversary", "25th")).join(", ")) : "✓ (grades ?)";
    }).join(" | ")} |`),
    "",
  ];
  for (const y of years) {
    out.push(`## ${y}`, "");
    if (YEAR_CHANGES[y]?.length) out.push("**Changes:** " + YEAR_CHANGES[y].map(esc).join("; ") + ".", "");
    for (const [grade, t] of Object.entries(TRIMS[y])) {
      const price = t.msrpByDriveUsd ? Object.entries(t.msrpByDriveUsd).filter(([, v]) => v).map(([d, v]) => `${d} $${v!.toLocaleString("en-US")}`).join(", ")
        : t.msrpBaseUsd ? `$${t.msrpBaseUsd.toLocaleString("en-US")}` : "?";
      out.push(`### ${y} ${grade}`, "", `- **Drive:** ${t.drivetrain.join("/")} · **Seats:** ${t.seats.join(" or ")} · **MSRP:** ${price}${t.priceNote ? ` (${esc(t.priceNote)})` : ""}`,
        `- **Standard:** ${t.standard.map(esc).join("; ")}`);
      for (const p of t.packages) out.push(`- **Option: ${esc(p.name)}**${p.priceUsd ? ` ($${p.priceUsd.toLocaleString("en-US")})` : ""}: ${p.contents.map(esc).join("; ")}${p.note ? ` *(${esc(p.note)})*` : ""}`);
      out.push("");
    }
  }
  out.push("## Decoding a VIN", "", esc(ref.vinDecoding.notes as string), "", "**Per-VIN option sources tried:**", "",
    ...(ref.vinDecoding.perVinOptionSources as { name: string; url: string; works: boolean | string; notes: string }[])
      .map((s) => `- **${esc(s.name)}** (${s.works === true ? "works" : s.works === false ? "doesn't work" : String(s.works)}): ${esc(s.notes)} \`${s.url}\``),
    "", "## Sources", "", ...ref.meta.sources.map((s: string) => `- ${s}`), "");
  return out.join("\n");
}

if (import.meta.main && process.argv.includes("--doc")) {
  const path = join(import.meta.dir, "..", "SIENNA-FEATURES.md");
  writeFileSync(path, renderDoc());
  console.log(`wrote ${path}`);
}
