/**
 * National market census for used 4th-generation (2021+) Siennas on cars.com, stored in the sales
 * history database (history.ts) and reported in analysis.md:
 *
 *  - Daily facet counts (MARKET_EVERY_MS): cars.com's filter panel states, for the whole national
 *    result set, how many cars have each colour, trim, drivetrain, CPO programme, deal rating and
 *    feature. One results page per scope (all used, AWD, AWD under the buyer's price and mileage
 *    caps) gives all of them.
 *  - Weekly shade census (SHADES_EVERY_MS): every card of every colour, read for its exact paint
 *    name (the photo caption), year, trim, drivetrain and price, aggregated by shade. The filter
 *    panel only knows cars.com's generic colours ("blue"), not Toyota's paints ("Blueprint").
 */
import type { Database } from "bun:sqlite";
import { trimGroup } from "./analyze.ts";
import { canonicalPaint } from "./paints.ts";
import type { Listing } from "./watch-listings.ts";

export const MARKET_EVERY_MS = 24 * 3_600_000;
export const SHADES_EVERY_MS = 7 * 24 * 3_600_000;
/** cars.com serves 24 cards a page; the largest colour (white, ~920) needs ~39 pages. */
const SHADE_MAX_PAGES = 50;

/** One national scope of the census and its extra search parameters. */
export const MARKET_SCOPES: { name: string; params: Record<string, string> }[] = [
  { name: "used 2021+", params: {} },
  { name: "used 2021+ AWD", params: { "drivetrain_slugs[]": "all_wheel_drive" } },
  { name: "used 2021+ AWD ≤100k mi ≤$55k", params: { "drivetrain_slugs[]": "all_wheel_drive", mileage_max: "100000", list_price_max: "55000" } },
];

/** cars.com's generic colour slugs (the exterior_color_slugs facet). */
export const CARS_COLOURS = ["white", "gray", "black", "silver", "blue", "red", "green", "brown", "gold", "beige"] as const;

export interface FacetCount { facet: string; value: string; name: string; count: number }

/**
 * Every filter option with a count in a cars.com results page. Counts are the option's "summary":
 * "3,421" for most facets, "82 vehicles" for the price and mileage steps. Options without a
 * number (the "All …" defaults) are skipped.
 */
export function parseFacets(html: string): FacetCount[] {
  const s = html.replace(/\\"/g, '"');
  const keys = [...s.matchAll(/"listing_search_filter_input_key":"([a-z_0-9]+)"/g)];
  const out: FacetCount[] = [];
  keys.forEach((k, i) => {
    const seg = s.slice(k.index!, i + 1 < keys.length ? keys[i + 1].index! : k.index! + 20_000);
    for (const m of seg.matchAll(/"name":"([^"]+)","value":"([^"]+)","selected":(?:true|false),"summary":"([\d,]+)(?: vehicles)?"/g)) {
      out.push({ facet: k[1], value: m[2], name: m[1].replace(/\\\//g, "/"), count: Number(m[3].replace(/,/g, "")) });
    }
  });
  return out;
}

const MARKET_SCHEMA = `
CREATE TABLE IF NOT EXISTS market_counts (
  date TEXT NOT NULL, scope TEXT NOT NULL, facet TEXT NOT NULL, value TEXT NOT NULL, name TEXT, count INTEGER,
  PRIMARY KEY (date, scope, facet, value));
CREATE TABLE IF NOT EXISTS market_shades (
  date TEXT NOT NULL, colour TEXT NOT NULL, paint TEXT NOT NULL, family TEXT, year INTEGER, trim_group TEXT, awd INTEGER,
  count INTEGER, median_price INTEGER, PRIMARY KEY (date, colour, paint, year, trim_group, awd));
`;

export function ensureMarketTables(db: Database): void { db.exec(MARKET_SCHEMA); }

/** Store one day's facet counts (replacing that day's earlier rows for the same scope). */
export function saveFacets(db: Database, date: string, scope: string, rows: FacetCount[]): void {
  ensureMarketTables(db);
  const ins = db.query("INSERT OR REPLACE INTO market_counts VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => { for (const r of rows) ins.run(date, scope, r.facet, r.value, r.name, r.count); })();
}

/** One aggregated shade row of the weekly census. */
export interface ShadeRow { colour: string; paint: string; family: string; year: number; trim_group: string; awd: number; count: number; median_price: number | null }

/**
 * Aggregate census cards by (cars.com colour, canonical paint, year, grade, AWD). Cards whose
 * caption names no paint count under "(not named)"; $0 "call for price" cards are left out of
 * the median price but counted.
 */
export function aggregateShades(colour: string, cards: Listing[]): ShadeRow[] {
  const groups = new Map<string, { row: Omit<ShadeRow, "count" | "median_price">; prices: number[]; n: number }>();
  for (const l of cards) {
    const p = canonicalPaint(l.paint, colour);
    const awd = /all|4wd|four/i.test(l.drivetrain ?? "") ? 1 : 0;
    const row = { colour, paint: p.name, family: p.family, year: l.year, trim_group: trimGroup(l.trim), awd };
    const key = JSON.stringify(row);
    const g = groups.get(key) ?? { row, prices: [], n: 0 };
    g.n++;
    if (l.price >= 1_000) g.prices.push(l.price);
    groups.set(key, g);
  }
  return [...groups.values()].map(({ row, prices, n }) => {
    const s = prices.sort((a, b) => a - b), m = s.length >> 1;
    return { ...row, count: n, median_price: s.length ? Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null };
  });
}

export function saveShades(db: Database, date: string, rows: ShadeRow[]): void {
  ensureMarketTables(db);
  const ins = db.query("INSERT OR REPLACE INTO market_shades VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (const r of rows) ins.run(date, r.colour, r.paint, r.family, r.year, r.trim_group, r.awd, r.count, r.median_price);
  })();
}
