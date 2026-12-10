import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRows, median, ols, priceModel, rav4Grade, report, toCsv, trimGroup, type HistRow } from "./analyze.ts";
import { BURST_NEW_VINS, RELIST_GAP_DAYS, recordHistory, type HistoryRules, type RunSummary } from "./history.ts";
import { emptyInventory, GONE_AFTER_MISSES, reconcile, type Inventory } from "./inventory.ts";
import type { Listing, Verdict } from "./watch-listings.ts";

const listing = (vin: string, allIn: number, extra: Partial<Listing> = {}): Listing => ({
  vin, source: "cars.com", searchId: "toyota-sienna-green-us", year: 2023, make: "Toyota", model: "Sienna", trim: "XLE",
  fuel: "Hybrid", drivetrain: "AWD", colorGeneric: "green", paint: "Cypress", miles: 30_000, price: allIn, allIn,
  priceNote: "", seller: "Dealer", distanceMi: 400, origin: "GRR", inRadius: false, url: `https://x/${vin}`,
  img: null, seatImg: null, seatingCapacity: null, pending: false, sellerLoc: { state: "OH" }, ...extra,
});
const ok: Verdict = { ok: true, reason: "", family: "sienna", seating: "7", colorNote: "", trimNote: "" };
const rules: HistoryRules = { family: () => "sienna", awd: () => true, green: () => true, toyotaCpo: () => false };
const KEY = "toyota-sienna-green-us@GRR";
let hour = 0;
const t = (): string => new Date(Date.UTC(2026, 11, 1) + hour++ * 3_600_000).toISOString();

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

/** Run reconcile + recordHistory for one watcher run that saw `ls`. */
function run(inv: Inventory, db: string, ls: Listing[], covers?: (key: string, l: Listing) => boolean): string {
  const at = t();
  reconcile(inv, ls.map((l) => ({ l, v: ok })), () => true, () => ok, at, covers);
  const summary: RunSummary = { at, seen: ls.length, vins: ls.length, ok: [KEY], errors: [], bySource: {} };
  recordHistory(db, inv, summary, rules);
  return at;
}

describe("recordHistory", () => {
  test("listed → price cut → sold: one episode with its observations; the first run's cars are censored", () => {
    dir = mkdtempSync(join(tmpdir(), "hist-"));
    const db = join(dir, "h.db"), inv = emptyInventory();
    run(inv, db, [listing("OLD", 40_000)]);
    run(inv, db, [listing("OLD", 40_000), listing("NEW", 45_000)]);
    const lastSeen = run(inv, db, [listing("OLD", 40_000), listing("NEW", 44_000, { miles: 30_050 })]);
    for (let i = 0; i < GONE_AFTER_MISSES; i++) run(inv, db, [listing("OLD", 40_000)]);
    const d = new Database(db);
    const eps = d.query("SELECT vin, censored, first_price, last_price, ended_at, min_all_in FROM episodes ORDER BY vin").all();
    expect(eps).toEqual([
      { vin: "NEW", censored: 0, first_price: 45_000, last_price: 44_000, ended_at: lastSeen, min_all_in: 44_000 },
      { vin: "OLD", censored: 1, first_price: 40_000, last_price: 40_000, ended_at: null, min_all_in: 40_000 },
    ]);
    const obs = d.query("SELECT o.all_in, o.miles FROM observations o JOIN episodes e ON e.id = o.episode_id WHERE e.vin = 'NEW' ORDER BY o.at").all();
    expect(obs).toEqual([{ all_in: 45_000, miles: 30_000 }, { all_in: 44_000, miles: 30_050 }]);
    const rows = loadRows(d);
    expect(rows.find((r) => r.vin === "NEW")).toMatchObject({ status: "sold", green: 1, awd: 1, trim_group: "XLE", seller_state: "OH" });
    expect(toCsv(rows).split("\n")[0]).toContain("days_listed");
    d.close();
  });

  test(`back within ${RELIST_GAP_DAYS} days reopens the episode; later it is a relisting`, () => {
    dir = mkdtempSync(join(tmpdir(), "hist-"));
    const db = join(dir, "h.db"), inv = emptyInventory();
    run(inv, db, [listing("A", 30_000)]);
    for (let i = 0; i < GONE_AFTER_MISSES; i++) run(inv, db, []);
    run(inv, db, [listing("A", 30_000)]);
    const d = new Database(db);
    expect(d.query("SELECT COUNT(*) AS n, MAX(ended_at) AS e FROM episodes").get()).toEqual({ n: 1, e: null });
    for (let i = 0; i < GONE_AFTER_MISSES; i++) run(inv, db, []);
    hour += RELIST_GAP_DAYS * 24 + 1;
    run(inv, db, [listing("A", 29_000)]);
    expect(d.query("SELECT COUNT(*) AS n FROM episodes WHERE ended_at IS NULL").get()).toEqual({ n: 1 });
    expect(d.query("SELECT COUNT(*) AS n FROM episodes").get()).toEqual({ n: 2 });
    d.close();
  });

  test("a car no search covers any more ends as untracked, not sold", () => {
    dir = mkdtempSync(join(tmpdir(), "hist-"));
    const db = join(dir, "h.db"), inv = emptyInventory();
    run(inv, db, [listing("A", 30_000), listing("U", 30_000)]);
    run(inv, db, [listing("A", 30_000)], (_k, l) => l.vin !== "U");
    const d = new Database(db);
    expect(d.query("SELECT ended_at IS NOT NULL AS ended, end_reason FROM episodes WHERE vin = 'U'").get()).toEqual({ ended: 1, end_reason: "untracked" });
    expect(loadRows(d).find((r) => r.vin === "U")?.status).toBe("untracked");
    d.close();
  });
});

test(`a run that first sees ${BURST_NEW_VINS}+ VINs (a new search) marks them censored; a dated listing isn't`, () => {
  dir = mkdtempSync(join(tmpdir(), "hist-"));
  const db = join(dir, "h.db"), inv = emptyInventory();
  run(inv, db, [listing("SEED", 30_000)]);
  const burst = Array.from({ length: BURST_NEW_VINS }, (_, i) => listing(`B${i}`, 30_000, i === 0 ? { listedAt: "2026-11-20T00:00:00.000Z" } : {}));
  run(inv, db, [listing("SEED", 30_000), ...burst]);
  run(inv, db, [listing("SEED", 30_000), ...burst, listing("ONE", 31_000)]);
  const d = new Database(db);
  const c = Object.fromEntries((d.query("SELECT vin, censored FROM episodes").all() as { vin: string; censored: number }[]).map((r) => [r.vin, r.censored]));
  expect([c.SEED, c.B0, c.B1, c.ONE]).toEqual([1, 0, 1, 0]);
  d.close();
});

describe("analysis", () => {
  test("trim groups", () => {
    expect(["XLE Woodland Edition", "XLE 8 Passenger", "LE 8-Passenger", "Platinum 7 Passenger", "XSE", "Hybrid"].map(trimGroup))
      .toEqual(["Woodland", "XLE", "LE", "Platinum", "XSE", "other"]);
  });
  test("median", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });
  test("ols recovers known coefficients and drops a constant dummy", () => {
    const X: number[][] = [], y: number[] = [];
    for (let i = 0; i < 40; i++) {
      const miles = (i * 7) % 13, green = i % 3 === 0 ? 1 : 0;
      X.push([1, miles, green, 0]);
      y.push(40_000 - 900 * miles + 1_500 * green + ((i * 37) % 11) - 5);
    }
    const m = ols(["intercept", "miles", "green", "never"], X, y)!;
    expect(m.names).toEqual(["intercept", "miles", "green"]);
    expect(m.coef[1]).toBeCloseTo(-900, -1);
    expect(m.coef[2]).toBeCloseTo(1_500, -1);
    expect(m.r2).toBeGreaterThan(0.99);
  });
  test("report renders with no data", () => {
    expect(report([], { since: null, runs: 0, vins: 0 })).toContain("Not enough data yet");
  });
});

describe("new cars", () => {
  test("recordHistory stores the isNew rule's answer", () => {
    dir = mkdtempSync(join(tmpdir(), "hist-"));
    const db = join(dir, "h.db"), inv = emptyInventory(), at = t();
    const ls = [listing("NEWCAR", 51_000, { year: 2026, miles: 3 }), listing("USED", 45_000)];
    reconcile(inv, ls.map((l) => ({ l, v: ok })), () => true, () => ok, at);
    recordHistory(db, inv, { at, seen: 2, vins: 2, ok: [KEY], errors: [], bySource: {} }, { ...rules, isNew: (l) => l.miles < 500 });
    const d = new Database(db);
    expect(d.query("SELECT vin, is_new FROM vehicles ORDER BY vin").all()).toEqual([{ vin: "NEWCAR", is_new: 1 }, { vin: "USED", is_new: 0 }]);
    d.close();
  });

  test("the price model leaves new cars out; the report lists them in their own section", () => {
    const now = Date.UTC(2026, 11, 9);
    const base = { status: "listed", make: "Toyota", model: "Sienna", family: "sienna", drivetrain: "AWD", awd: 1, green: 0, paint_family: "blue",
      source: "cars.com", seller: "Dealer", url: "https://x", first_seen: "2026-12-08T00:00:00Z", last_seen: "2026-12-09T00:00:00Z",
      ended_at: null, censored: 0, ship_price: null, is_new: 0, ever_matched: 1, days_listed: 1, msrp_new: 47_120, msrp_build: null } as const;
    const rows: HistRow[] = [];
    let id = 0;
    for (const year of [2021, 2022, 2023, 2024, 2025, 2026]) for (const g of ["XLE", "Limited"]) for (const m of [10_000, 30_000, 50_000]) {
      const price = 30_000 + (year - 2021) * 1_000 + (g === "Limited" ? 3_000 : 0) - m / 10;
      rows.push({ ...base, id: ++id, vin: `V${id}`, year, trim: g, trim_group: g, last_miles: m, last_price: price, last_all_in: price } as unknown as HistRow);
    }
    rows.push({ ...base, id: ++id, vin: "NEW1", year: 2026, trim: "XLE", trim_group: "XLE", last_miles: 2, last_price: 50_000, last_all_in: 50_000, is_new: 1 } as unknown as HistRow);
    rows.push({ ...base, id: ++id, vin: "NEW2", year: 2026, trim: "XLE", trim_group: "XLE", last_miles: 900, last_price: 99_000, last_all_in: 99_000, is_new: 1 } as unknown as HistRow);
    const pm = priceModel(rows)!;
    expect(pm.sample.some((r) => r.is_new)).toBe(false);
    const md = report(rows, { since: "2026-12-08", runs: 2, vins: rows.length }, now);
    expect(md).toContain("### New Siennas for comparison");
    expect(md).toContain("| 2026 XLE | 2 | $74,500 | $27,380 |");
    expect(md).toContain("Used Siennas that met the criteria");
  });
});

test("RAV4 grades: longer names first", () => {
  expect(rav4Grade("XLE Premium AWD")).toBe("XLE Premium");
  expect(rav4Grade("XSE")).toBe("XSE");
  expect(rav4Grade("SE AWD")).toBe("SE");
  expect(rav4Grade("Hybrid LE")).toBe("LE");
  expect(rav4Grade("GR Sport")).toBe("GR Sport");
  expect(rav4Grade("")).toBe("other");
});
