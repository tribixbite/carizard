/**
 * Trim resolution for watch-listings.ts: VIN decoding first, listing text second.
 *
 * Sources, in the order they are trusted:
 *  1. Toyota's own Part 565 VIN filings for the Sienna (VIN position 4 = grade).
 *  2. A hand-checked override (watch/trim-overrides.json) for VINs Toyota files without a grade.
 *  3. The trim the listing site states.
 *  4. The listing's own text (seller's notes, features/specs, title), never the rest of the page.
 *  5. NHTSA vPIC's decode (covers every make; cached per VIN in watch/vin-cache.json).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CACHE_PATH = join(import.meta.dir, "vin-cache.json");
const OVERRIDES_PATH = join(import.meta.dir, "trim-overrides.json");
const VPIC_BATCH = "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
/** vPIC accepts up to 50 VINs per batch request. */
const VPIC_BATCH_SIZE = 50;
const FIRECRAWL_KEY_PATH = join(import.meta.dir, "firecrawl-api.key");
const BRIDGE_URL = process.env.BRIDGE_URL ?? "http://127.0.0.1:18963";
const BRIDGE_TOOL_URL = `${BRIDGE_URL}/tool`;
const BRIDGE_HEALTH_URL = `${BRIDGE_URL}/health`;
/** Edge polling for the seller's-notes section: 12 × 5 s covers the ~10 s challenge with room. */
const EDGE_POLLS = 12;
const EDGE_POLL_MS = 5000;
/** A failed seller-notes fetch is retried after this long. */
const NOTES_RETRY_MS = 24 * 3600_000;

/**
 * Sienna VIN position 4 → grade, from Toyota Motor Manufacturing Indiana's Part 565 filings on
 * NHTSA vPIC (H4-00 for 2021, 22-06-014-00, 23-005-01, 24-017-00, 25-017-00).
 * - C is filed as "Others" (2023–24, where the Woodland lands) and as XSE/XLE without the Hawaii
 *   destination package (2025): every possibility is a wanted grade.
 * - G is filed with no grade ("Trim Level: -"); cars.com shows it on LE and XSE vans alike.
 */
export const SIENNA_GRADE: Record<string, string | null> = {
  A: "XLE Woodland Edition",
  B: "LE Plus",
  C: "Woodland / XLE / XSE",
  D: "XSE Plus",
  E: "Platinum",
  G: null,
  J: "XLE Plus",
  K: "LE",
  X: "XSE",
  Y: "XLE",
  Z: "Limited",
};

/** VIN position 5 on a Sienna: S = AXLH45 (AWD), R = AXLH40 (FWD). */
export const siennaAwdFromVin = (vin: string): boolean | null =>
  vin[4] === "S" ? true : vin[4] === "R" ? false : null;

export interface VpicInfo { trim: string; series: string; seats: string; drive: string; errorCode: string }
/**
 * One cars.com detail-page lookup: the grade its own text names, and its interior colour
 * (`"interior_color"` in the page data; undefined = looked up before interiors were read).
 */
interface NotesInfo { trim: string | null; fetched: string; ok: boolean; source: string; interior?: string | null }
interface CacheEntry { vpic?: VpicInfo; notes?: NotesInfo }
type Cache = Record<string, CacheEntry>;

let cache: Cache | null = null;
const loadCache = (): Cache => (cache ??= existsSync(CACHE_PATH) ? (JSON.parse(readFileSync(CACHE_PATH, "utf8")) as Cache) : {});
export const saveCache = (): void => { if (cache) writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 1)); };

let overrides: Record<string, { trim: string; source: string }> | null = null;
const loadOverrides = () => (overrides ??= existsSync(OVERRIDES_PATH) ? JSON.parse(readFileSync(OVERRIDES_PATH, "utf8")) : {});

/** Decode every VIN not yet cached through vPIC's batch endpoint. Failures leave the VIN uncached. */
export async function decodeVins(vins: string[], log: (m: string) => void): Promise<void> {
  const c = loadCache();
  const todo = [...new Set(vins)].filter((v) => /^[A-HJ-NPR-Z0-9]{17}$/.test(v) && !c[v]?.vpic);
  for (let i = 0; i < todo.length; i += VPIC_BATCH_SIZE) {
    const batch = todo.slice(i, i + VPIC_BATCH_SIZE);
    try {
      const res = await fetch(VPIC_BATCH, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `format=json&data=${batch.join(";")}`,
      });
      if (!res.ok) { log(`vPIC: HTTP ${res.status}`); continue; }
      const { Results } = (await res.json()) as { Results: Record<string, string>[] };
      for (const r of Results) {
        (c[r.VIN] ??= {}).vpic = {
          trim: (r.Trim ?? "").trim(), series: (r.Series ?? "").trim(), seats: (r.Seats ?? "").trim(),
          drive: (r.DriveType ?? "").trim(), errorCode: r.ErrorCode ?? "",
        };
      }
    } catch (e) { log(`vPIC: ${(e as Error).message}`); }
  }
  if (todo.length) log(`vPIC: decoded ${todo.length} new VINs`);
}

export const vpicOf = (vin: string): VpicInfo | undefined => loadCache()[vin]?.vpic;

/** Sienna grade words, longest first so "XLE"/"XSE" win over "LE". */
const SIENNA_GRADE_WORD = /\bsienna\b(?:\s+(?:hybrid|awd|fwd|minivan|van|\d{4}))*\s+(xle|xse|le|limited|platinum|woodland)\b/gi;

/** Section ids on a cars.com detail page that describe THIS vehicle (not reviews, ads or other listings). */
const OWN_SECTIONS = ["sellers-notes", "features-and-specs"];

/** Text of the listing's own title and sections; everything else on the page is dropped. */
export function ownListingText(html: string): string {
  const parts: string[] = [];
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1) parts.push(h1[1]);
  for (const id of OWN_SECTIONS) {
    const start = html.search(new RegExp(`<section[^>]*\\bid="${id}"`, "i"));
    if (start < 0) continue;
    // Neither section nests another <section>, so the first </section> after it closes it.
    const end = html.indexOf("</section>", start);
    parts.push(html.slice(start, end < 0 ? start + 20_000 : end));
  }
  return parts
    .join(" \n ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
}

/**
 * Sienna grade named in the listing's own text ("2024 Toyota Sienna LE AWD ..."), or null when the
 * text names none or names more than one (e.g. "XLE features at an LE price").
 */
export function siennaTrimFromText(text: string): string | null {
  const found = new Set<string>();
  for (const m of text.matchAll(SIENNA_GRADE_WORD)) {
    const g = m[1].toLowerCase();
    found.add(g === "xle" || g === "xse" || g === "le" ? g.toUpperCase() : g[0].toUpperCase() + g.slice(1));
  }
  // "Sienna XLE Woodland" names one van: fold Woodland into its XLE base.
  if (found.has("Woodland")) { found.delete("XLE"); found.delete("XSE"); }
  return found.size === 1 ? [...found][0] : null;
}

export interface ResolvedTrim {
  /** Best trim, or "" when unknown. */
  trim: string;
  source: "VIN (Toyota filing)" | "override" | "listing" | "seller notes" | "vPIC" | "unknown";
  /** Disagreement or gap worth showing next to the listing. */
  note: string;
}

/** One grade word per trim string; Woodland outranks the XLE it is built on. */
const gradeKey = (t: string): string => {
  for (const g of ["woodland", "platinum", "limited", "xse", "xle", "le"]) if (new RegExp(`\\b${g}\\b`, "i").test(t)) return g;
  return "";
};

/** Seat count the listing states ("XSE 7 Passenger"), which the VIN grade code doesn't carry. */
const seatsSuffix = (t: string): string => {
  const m = /\b([78])[- ]?pass/i.exec(t);
  return m ? ` ${m[1]}-Passenger` : "";
};

/** Pick a Sienna's trim from the VIN, then the override, listing trim, seller notes and vPIC. */
export function resolveSiennaTrim(vin: string, listedTrim: string): ResolvedTrim {
  const code = vin[3];
  const filed = SIENNA_GRADE[code];
  const listed = listedTrim.trim();
  if (filed && code !== "C") {
    const note = listed && gradeKey(listed) !== gradeKey(filed) ? `listed as "${listed}"; VIN says ${filed}` : "";
    return { trim: filed + seatsSuffix(listed), source: "VIN (Toyota filing)", note };
  }
  const ov = loadOverrides()[vin];
  if (ov) return { trim: ov.trim, source: "override", note: `checked: ${ov.source}` };
  if (listed) return { trim: listed, source: "listing", note: code === "G" ? "VIN code G has no grade on file" : "" };
  const notes = loadCache()[vin]?.notes?.trim;
  if (notes) return { trim: notes, source: "seller notes", note: "" };
  if (filed) return { trim: filed, source: "VIN (Toyota filing)", note: "" }; // C: all wanted grades
  const vp = vpicOf(vin)?.trim;
  if (vp) return { trim: vp, source: "vPIC", note: "" };
  return { trim: "", source: "unknown", note: `trim unknown (VIN code ${code}, no seller-notes text)` };
}

/** Non-Sienna trims: the listing's, else vPIC's. */
export function resolveOtherTrim(vin: string, listedTrim: string): ResolvedTrim {
  if (listedTrim.trim()) return { trim: listedTrim.trim(), source: "listing", note: "" };
  const vp = vpicOf(vin)?.trim;
  return vp ? { trim: vp, source: "vPIC", note: "" } : { trim: "", source: "unknown", note: "trim not stated" };
}

/** True when a seller-notes lookup for this VIN is due (never tried, or failed more than a day ago). */
export function notesDue(vin: string): boolean {
  const n = loadCache()[vin]?.notes;
  return !n || (!n.ok && Date.now() - Date.parse(n.fetched) > NOTES_RETRY_MS);
}

/** True when a detail-page read for this VIN's interior is due (never read for it, or failed over a day ago). */
export function interiorDue(vin: string): boolean {
  const n = loadCache()[vin]?.notes;
  return !n || (n.ok ? n.interior === undefined : Date.now() - Date.parse(n.fetched) > NOTES_RETRY_MS);
}

/** The interior colour a cars.com detail page gave for this VIN, if any. */
export const cachedInterior = (vin: string): string | null => loadCache()[vin]?.notes?.interior ?? null;

/** The interior colour in a cars.com detail page's data ("Black"); null when it isn't stated. */
export function parseCarsInterior(html: string): string | null {
  const c = /"interior_color"\s*:\s*"([^"]*)"/.exec(html)?.[1]?.trim();
  return c && !/^(unknown|unavail|n\/?a|other)$/i.test(c) ? c : null;
}

export function recordNotes(vin: string, info: Omit<NotesInfo, "fetched">): void {
  (loadCache()[vin] ??= {}).notes = { ...info, fetched: new Date().toISOString() };
}

/**
 * Firecrawl key: FIRECRAWL_API_KEY, else watch/firecrawl-api.key (gitignored). Cron doesn't read
 * ~/.bashrc or ~/.secrets, so the file is what the hourly run uses.
 */
const firecrawlKey = (): string =>
  process.env.FIRECRAWL_API_KEY ?? (existsSync(FIRECRAWL_KEY_PATH) ? readFileSync(FIRECRAWL_KEY_PATH, "utf8").trim() : "");

/**
 * Fetch a cars.com detail page through Firecrawl. cars.com serves its Cloudflare challenge to
 * headless Chromium and Kitesurf on detail pages, though not on searches. Null when no key is set.
 */
export async function fetchViaFirecrawl(url: string): Promise<string | null> {
  const key = firecrawlKey();
  if (!key) return null;
  const res = await fetch("https://api.firecrawl.dev/v2/scrape", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ url, formats: ["rawHtml"], proxy: "auto", maxAge: 0 }),
  });
  if (!res.ok) throw new Error(`Firecrawl HTTP ${res.status}`);
  const j = (await res.json()) as { data?: { rawHtml?: string } };
  return j.data?.rawHtml ?? null;
}

/** One call to the CFC bridge's HTTP tool endpoint (the same one its MCP relay uses). */
async function bridgeTool(method: string, params: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(BRIDGE_TOOL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(process.env.BRIDGE_TOKEN ? { Authorization: `Bearer ${process.env.BRIDGE_TOKEN}` } : {}) },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(90_000),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: unknown; result?: { result?: unknown } };
  if (!res.ok || body.error) throw new Error(`bridge ${method}: HTTP ${res.status} ${JSON.stringify(body.error ?? "").slice(0, 200)}`);
  return body.result?.result;
}

/**
 * Fetch a page in the phone's real Edge through the CFC bridge (termux-tools/bridge, :18963), which
 * clears cars.com's Cloudflare check in ~10 s where headless browsers never do. Reuses one tab of
 * the bridge's MCP tab group (the bridge has no close-tab tool) and leaves it on about:blank.
 * Null when the bridge isn't running; throws when the page never gets past the challenge.
 */
export async function fetchViaEdge(url: string, readySelector = "section#sellers-notes"): Promise<string | null> {
  const health = await fetch(BRIDGE_HEALTH_URL, { signal: AbortSignal.timeout(3000) }).catch(() => null);
  if (!health?.ok || ((await health.json()) as { clients?: number }).clients === 0) return null;
  const ctx = (await bridgeTool("tabs_context_mcp", { createIfEmpty: true })) as { tabs?: { id: number; url: string }[] };
  // A tab this watcher left on about:blank, or one still on a cars.com detail page; else a new one.
  const reuse = ctx.tabs?.find((t) => t.url === "about:blank" || t.url.startsWith("https://www.cars.com/vehicledetail/"));
  const newTab = async () => ((await bridgeTool("tabs_create_mcp", {})) as { tabId: number }).tabId;
  try {
    return await loadInTab(reuse?.id ?? (await newTab()), url, readySelector);
  } catch (e) {
    // The bridge can list a tab Edge has already closed ("No tab with id: …"): retry in a new one.
    if (!reuse || !/No tab with id/i.test((e as Error).message)) throw e;
    return await loadInTab(await newTab(), url, readySelector);
  }
}

/** Navigate one bridge tab to url and return its HTML once readySelector exists. */
async function loadInTab(tabId: number, url: string, readySelector: string): Promise<string> {
  try {
    await bridgeTool("navigate", { tabId, url });
    const probe = `document.querySelector(${JSON.stringify(readySelector)}) ? document.documentElement.outerHTML : ""`;
    for (let i = 0; i < EDGE_POLLS; i++) {
      await Bun.sleep(EDGE_POLL_MS);
      const html = await bridgeTool("javascript_tool", { action: "javascript_exec", tabId, text: probe });
      // javascript_exec returns the value JSON-encoded.
      const page = typeof html === "string" ? (JSON.parse(html) as string) : "";
      if (page) return page;
    }
    throw new Error(`Edge: ${readySelector} never appeared (Cloudflare challenge or layout change)`);
  } finally {
    // The bridge's navigate prefixes https:// onto "about:blank", so blank the tab from the page.
    await bridgeTool("javascript_tool", { action: "javascript_exec", tabId, text: 'location.replace("about:blank"); 1' }).catch(() => undefined);
  }
}
