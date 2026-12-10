import { describe, expect, test } from "bun:test";
import {
  emptyInventory, GONE_AFTER_MISSES, HEALTH_ALERT_AFTER, PRUNE_GONE_DAYS, rankMove, reconcile, unhealthy, updateHealth, type Inventory,
} from "./inventory.ts";
import type { Listing, Verdict } from "./watch-listings.ts";

const listing = (vin: string, allIn: number, extra: Partial<Listing> = {}): Listing => ({
  vin, source: "cars.com", searchId: "toyota-sienna", year: 2022, make: "Toyota", model: "Sienna", trim: "XLE",
  fuel: "Hybrid", drivetrain: "AWD", colorGeneric: "blue", paint: null, miles: 50_000, price: allIn, allIn,
  priceNote: "", seller: "Dealer", distanceMi: 10, origin: "GRR", inRadius: true, url: `https://x/${vin}`,
  img: null, seatImg: null, seatingCapacity: null, pending: false, ...extra,
});
const ok: Verdict = { ok: true, reason: "", family: "sienna", seating: "7", colorNote: "", trimNote: "" };
const no: Verdict = { ok: false, reason: "Sienna trim", family: "sienna", seating: "7", colorNote: "", trimNote: "" };
const judgeOk = (): Verdict => ok;
const allOk = (): boolean => true;
let hour = 0;
const t = (): string => new Date(Date.UTC(2026, 11, 1) + hour++ * 3_600_000).toISOString();

/** An inventory that has already seen one run with the given listings. */
function seeded(...ls: Listing[]): Inventory {
  const inv = emptyInventory();
  reconcile(inv, ls.map((l) => ({ l, v: ok })), allOk, judgeOk, t());
  return inv;
}

describe("reconcile", () => {
  test("the first run announces nothing", () => {
    const inv = emptyInventory();
    const ch = reconcile(inv, [{ l: listing("A", 30_000), v: ok }], allOk, judgeOk, t());
    expect(ch.newMatches.size).toBe(0);
    expect(inv.items.A.firstMatched).toBeDefined();
  });

  test("a listing that skips a scrape and returns is neither gone nor new", () => {
    const inv = seeded(listing("A", 30_000), listing("B", 31_000));
    const miss = reconcile(inv, [{ l: listing("A", 30_000), v: ok }], allOk, judgeOk, t());
    expect(miss.gone).toHaveLength(0);
    expect(inv.items.B.status).toBe("missing");
    const back = reconcile(inv, [{ l: listing("A", 30_000), v: ok }, { l: listing("B", 31_000), v: ok }], allOk, judgeOk, t());
    expect(back.newMatches.size).toBe(0);
    expect(back.back.has("B")).toBe(true);
    expect(inv.items.B.status).toBe("active");
  });

  test(`gone after ${GONE_AFTER_MISSES} successful runs without it, reported once`, () => {
    const inv = seeded(listing("A", 30_000), listing("B", 31_000));
    const runs = Array.from({ length: GONE_AFTER_MISSES + 1 }, () => reconcile(inv, [{ l: listing("A", 30_000), v: ok }], allOk, judgeOk, t()));
    expect(runs.map((c) => c.gone.length)).toEqual([...Array(GONE_AFTER_MISSES - 1).fill(0), 1, 0]);
    expect(inv.items.B.status).toBe("gone");
  });

  test("a failed search doesn't count as a miss", () => {
    const inv = seeded(listing("B", 31_000));
    for (let i = 0; i < GONE_AFTER_MISSES + 2; i++) reconcile(inv, [], () => false, judgeOk, t());
    expect(inv.items.B).toMatchObject({ status: "active", missedRuns: 0 });
  });

  test("a gone listing that comes back is not new", () => {
    const inv = seeded(listing("B", 31_000));
    for (let i = 0; i < GONE_AFTER_MISSES; i++) reconcile(inv, [], allOk, judgeOk, t());
    const ch = reconcile(inv, [{ l: listing("B", 31_000), v: ok }], allOk, judgeOk, t());
    expect(ch.newMatches.size).toBe(0);
    expect(inv.items.B.status).toBe("active");
  });

  test("new = first time a VIN passes the criteria, even if it was tracked before", () => {
    const inv = emptyInventory();
    reconcile(inv, [{ l: listing("C", 30_000, { trim: "" }), v: no }], allOk, judgeOk, t());
    const ch = reconcile(inv, [{ l: listing("C", 30_000), v: ok }], allOk, judgeOk, t());
    expect([...ch.newMatches]).toEqual(["C"]);
    const again = reconcile(inv, [{ l: listing("C", 30_000), v: ok }], allOk, judgeOk, t());
    expect(again.newMatches.size).toBe(0);
  });

  test("drops of $500+ are reported and the price history grows only on change", () => {
    const inv = seeded(listing("A", 30_000));
    expect(reconcile(inv, [{ l: listing("A", 29_800), v: ok }], allOk, judgeOk, t()).drops.size).toBe(0);
    const ch = reconcile(inv, [{ l: listing("A", 29_000), v: ok }], allOk, judgeOk, t());
    expect(ch.drops.get("A")).toBe(800);
    reconcile(inv, [{ l: listing("A", 29_000), v: ok }], allOk, judgeOk, t());
    expect(inv.items.A.prices.map((p) => p.allIn)).toEqual([30_000, 29_800, 29_000]);
  });

  test("an all-in change from a source switch or fee estimate isn't announced as a drop", () => {
    const inv = seeded(listing("A", 48_997, { source: "Edmunds", price: 46_998 }));
    const ch = reconcile(inv, [{ l: listing("A", 46_811, { source: "CarMax", price: 45_998 }), v: ok }], allOk, judgeOk, t());
    expect(ch.drops.size).toBe(0);
    expect(inv.items.A.prices.map((p) => p.allIn)).toEqual([48_997, 46_811]);
    const fee = reconcile(inv, [{ l: listing("A", 46_000, { source: "CarMax", price: 45_998 }), v: ok }], allOk, judgeOk, t());
    expect(fee.drops.size).toBe(0);
  });

  test("a purchase-pending Carvana car is tracked but not a match", () => {
    const inv = seeded();
    const ch = reconcile(inv, [{ l: listing("P", 30_000, { source: "Carvana", pending: true }), v: ok }], allOk, judgeOk, t());
    expect(ch.newMatches.size).toBe(0);
    expect(inv.items.P.firstMatched).toBeUndefined();
  });

  test(`gone listings are pruned after ${PRUNE_GONE_DAYS} days`, () => {
    const inv = seeded(listing("B", 31_000));
    for (let i = 0; i < GONE_AFTER_MISSES; i++) reconcile(inv, [], allOk, judgeOk, t());
    hour += PRUNE_GONE_DAYS * 24 + 1;
    reconcile(inv, [], allOk, judgeOk, t());
    expect(inv.items.B).toBeUndefined();
  });
});

describe("missing needs every search that listed the car", () => {
  const twoKeys = ["toyota-sienna@GRR", "edmunds-sienna@GRR"];
  test("a car also on Edmunds isn't missed by runs that skip Edmunds", () => {
    const inv = emptyInventory();
    reconcile(inv, [{ l: listing("E", 30_000), v: ok, keys: twoKeys }], allOk, judgeOk, t());
    const carsOnly = (k: string): boolean => k === "toyota-sienna@GRR";
    for (let i = 0; i < GONE_AFTER_MISSES + 2; i++) reconcile(inv, [], carsOnly, judgeOk, t());
    expect(inv.items.E).toMatchObject({ status: "active", missedRuns: 0 });
    // Both searches complete without it: now it counts.
    const runs = Array.from({ length: GONE_AFTER_MISSES }, () => reconcile(inv, [], allOk, judgeOk, t()));
    expect(inv.items.E.status).toBe("gone");
    expect(runs.at(-1)!.goneAll.map((it) => it.vin)).toEqual(["E"]);
  });

  test("a search that stopped listing the car long ago no longer vouches for it", () => {
    const inv = emptyInventory();
    reconcile(inv, [{ l: listing("F", 30_000), v: ok, keys: twoKeys }], allOk, judgeOk, t());
    hour += 72;
    reconcile(inv, [{ l: listing("F", 30_000), v: ok, keys: ["toyota-sienna@GRR"] }], allOk, judgeOk, t());
    reconcile(inv, [], (k) => k === "toyota-sienna@GRR", judgeOk, t());
    expect(inv.items.F).toMatchObject({ status: "missing", missedRuns: 1 });
  });

  test("seenNew lists every first-time VIN, rejected or not; goneAll every sale", () => {
    const inv = seeded(listing("A", 30_000));
    const ch = reconcile(inv, [{ l: listing("A", 30_000), v: ok }, { l: listing("R", 30_000), v: no }], allOk, judgeOk, t());
    expect([...ch.seenNew]).toEqual(["R"]);
    for (let i = 0; i < GONE_AFTER_MISSES - 1; i++) reconcile(inv, [{ l: listing("A", 30_000), v: ok }], allOk, judgeOk, t());
    const last = reconcile(inv, [{ l: listing("A", 30_000), v: ok }], allOk, judgeOk, t());
    expect(last.goneAll.map((it) => it.vin)).toEqual(["R"]);
    expect(last.gone).toHaveLength(0); // never a match, so not a "sold" match
  });

  test("a car its searches no longer cover is ended as untracked, not sold, and revives if seen", () => {
    const gray = listing("G", 30_000, { searchId: "cv-rav4", origin: null, colorGeneric: "gray" });
    const inv = seeded(gray, listing("A", 30_000));
    const noGray = (k: string, l: Listing): boolean => !(k === "cv-rav4" && l.colorGeneric === "gray");
    const ch = reconcile(inv, [{ l: listing("A", 30_000), v: ok }], allOk, judgeOk, t(), noGray);
    expect(inv.items.G).toMatchObject({ status: "gone", untracked: true });
    expect(ch.untracked).toBe(1);
    expect(ch.goneAll).toHaveLength(0);
    expect(ch.gone).toHaveLength(0);
    reconcile(inv, [{ l: gray, v: ok }], allOk, judgeOk, t(), noGray);
    expect(inv.items.G.status).toBe("active");
    expect(inv.items.G.untracked).toBeUndefined();
  });
});

describe("updateHealth", () => {
  test(`reports a search once at ${HEALTH_ALERT_AFTER} failures in a row, and its recovery`, () => {
    const inv = emptyInventory();
    const fail = new Map([["edmunds-sienna@GRR", "adb: device offline"]]);
    const results = Array.from({ length: HEALTH_ALERT_AFTER + 1 }, () => updateHealth(inv, [], fail, t()));
    expect(results.map((r) => r.failing.length)).toEqual([...Array(HEALTH_ALERT_AFTER - 1).fill(0), 1, 0]);
    expect(unhealthy(inv).map(([k, h]) => [k, h.lastError])).toEqual([["edmunds-sienna@GRR", "adb: device offline"]]);
    expect(updateHealth(inv, ["edmunds-sienna@GRR"], new Map(), t()).recovered).toEqual(["edmunds-sienna@GRR"]);
    expect(unhealthy(inv)).toHaveLength(0);
  });
});

describe("rankMove", () => {
  test("arrows against the previous post", () => {
    expect(rankMove(["A", "B", "C"], "C", 1)).toBe("▲2");
    expect(rankMove(["A", "B", "C"], "A", 3)).toBe("▼2");
    expect(rankMove(["A", "B", "C"], "B", 2)).toBe("");
    expect(rankMove(["A"], "Z", 1)).toBe("🆕");
  });
});
