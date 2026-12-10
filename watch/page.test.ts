import { describe, expect, test } from "bun:test";
import { filtersFromHash, filtersToHash, matchesQuery, parseQuery, type PageRow } from "./inventory-page.ts";
import { driveLabel, familyOf, interiorLabel, judge, type Listing } from "./watch-listings.ts";

const row = (extra: Partial<PageRow> = {}): PageRow => ({
  vin: "5TDYSKFC9TS311843", status: "active", pending: false, firstSeen: "", firstMatched: null, lastSeen: "", goneAt: null,
  prices: [], ok: true, reason: "", family: "sienna", seating: "7", notes: [], year: 2024, make: "Toyota", model: "Sienna",
  trim: "XLE", paint: "Blueprint", miles: 20_000, allIn: 45_000, priceNote: "", where: "Zeigler, Grand Rapids",
  source: "cars.com", url: "", img: null, deal: null, belowMarket: null, value: null, valueNote: null, rank: null,
  newCar: false, compare: false, drive: "AWD", interior: "Black leather", equipment: null, standard: [], ...extra,
});

describe("search box", () => {
  test("words must all match, in any field", () => {
    expect(matchesQuery(row(), parseQuery("blue awd leather"))).toBe(true);
    expect(matchesQuery(row({ drive: "FWD (VIN)" }), parseQuery("blue awd"))).toBe(false);
    // "awd" looks only at the drivetrain, not at a reason such as "not AWD".
    expect(matchesQuery(row({ drive: "FWD", ok: false, reason: "not AWD" }), parseQuery("awd"))).toBe(false);
  });
  test("a quoted phrase matches only as written", () => {
    expect(matchesQuery(row(), parseQuery('"black leather"'))).toBe(true);
    // Black paint with gray leather: both words appear, the phrase doesn't.
    const r = row({ paint: "Midnight Black", interior: "Gray leather" });
    expect(matchesQuery(r, parseQuery("black leather"))).toBe(true);
    expect(matchesQuery(r, parseQuery('"black leather"'))).toBe(false);
  });
  test("field prefixes limit a word to one field", () => {
    const r = row({ paint: "Midnight Black", interior: "Gray leather" });
    expect(matchesQuery(r, parseQuery("interior:black"))).toBe(false);
    expect(matchesQuery(r, parseQuery("colour:black interior:leather"))).toBe(true);
    expect(matchesQuery(row(), parseQuery('seats:"black leather"'))).toBe(true);
  });
  test("-word excludes and commas or 'or' give alternatives", () => {
    expect(matchesQuery(row(), parseQuery("blue -xle"))).toBe(false);
    expect(matchesQuery(row({ paint: "Cypress" }), parseQuery("blue, cypress"))).toBe(true);
    expect(matchesQuery(row({ paint: "Cypress" }), parseQuery("blue or cypress"))).toBe(true);
    expect(matchesQuery(row({ paint: "Silver" }), parseQuery("blue | cypress"))).toBe(false);
    expect(parseQuery("  ")).toEqual([]);
  });
  test("numeric limits on price, miles, year and value", () => {
    expect(matchesQuery(row(), parseQuery("price<50k mi<=20,000 year>=2024"))).toBe(true);
    expect(matchesQuery(row(), parseQuery("price<45k"))).toBe(false);
    expect(matchesQuery(row(), parseQuery("price<=$45,000"))).toBe(true);
    expect(matchesQuery(row(), parseQuery("blue -year<2024"))).toBe(true);
    // No value score (not a Sienna): a value limit doesn't hold.
    expect(matchesQuery(row({ value: null }), parseQuery("value<60k"))).toBe(false);
    expect(matchesQuery(row({ value: 52_000 }), parseQuery("value<60k"))).toBe(true);
  });
  test("=word matches whole words only", () => {
    const r = row({ interior: "Black leatherette" });
    expect(matchesQuery(r, parseQuery("leather"))).toBe(true);
    expect(matchesQuery(r, parseQuery("=leather"))).toBe(false);
    expect(matchesQuery(row(), parseQuery("interior:=leather"))).toBe(true);
    // Bare material words look only at the interior, not at equipment text.
    expect(matchesQuery(row({ interior: "Gray SofTex leatherette", standard: ["leather-wrapped steering wheel"] }), parseQuery("=leather"))).toBe(false);
  });
  test("an unknown prefix stays part of the word", () => {
    expect(parseQuery("foo:bar")).toEqual([[{ text: "foo:bar", neg: false, field: null }]]);
  });
});

const listing = (extra: Partial<Listing> = {}): Listing => ({
  vin: "5TDYSKFC9RS311843", source: "cars.com", searchId: "toyota-sienna", year: 2024, make: "Toyota", model: "Sienna", trim: "XLE",
  fuel: "Hybrid", drivetrain: null, colorGeneric: "blue", paint: "Blueprint", miles: 20_000, price: 45_000, allIn: 45_000,
  priceNote: "", seller: "Dealer", distanceMi: 10, origin: "GRR", inRadius: true, url: "https://x", img: null, seatImg: null,
  seatingCapacity: null, pending: false, ...extra,
});

describe("shared links", () => {
  test("filters round-trip through the address", () => {
    const f = { q: 'blue "black leather" price<50k', family: "all", scope: "all" as const, showGone: true, sort: "price" as const };
    expect(filtersFromHash(filtersToHash(f))).toEqual(f);
    expect(filtersFromHash("#scope=bogus&sort=nope")).toEqual({});
  });
});

describe("page labels", () => {
  test("drive comes from the listing, else a Sienna's VIN", () => {
    expect(driveLabel(listing({ drivetrain: "All-wheel Drive" }))).toBe("AWD");
    expect(driveLabel(listing({ drivetrain: "2 Wheel Drive - Front" }))).toBe("FWD");
    expect(driveLabel(listing())).toBe("AWD (VIN)");
    expect(driveLabel(listing({ vin: "5TDYRKEC9RS311843" }))).toBe("FWD (VIN)");
  });
  test("interior keeps the listing's material, else the grade's, and drops non-interior text", () => {
    expect(interiorLabel("Black leather", ["SofTex heated front seats"])).toBe("Black leather");
    expect(interiorLabel("Gray", ["SofTex heated front seats"])).toBe("Gray SofTex leatherette (per grade)");
    expect(interiorLabel("Gray", ["leather/ventilated seats via XSE Premium Pkg", "leather heated + ventilated front seats"])).toBe("Gray leather (per grade)");
    // A build record upgrades (XSE Premium leather) but never downgrades (a Limited's generic "cloth").
    expect(interiorLabel("Black", ["SofTex sport seats, heated"], "leather")).toBe("Black leather (build record)");
    expect(interiorLabel("Gray", ["leather heated + ventilated front seats"], "cloth")).toBe("Gray leather (per grade)");
    expect(interiorLabel("Roof Rails", [])).toBe("");
    expect(interiorLabel(null, ["fabric seats, 8-way power driver"])).toBe("cloth (per grade)");
  });
});

describe("RAV4 (comparison only)", () => {
  const rav = (extra: Partial<Listing> = {}): Listing =>
    listing({ vin: "JTMEWRFV1RD000001", searchId: "toyota-rav4_hybrid", model: "RAV4 Hybrid", trim: "XLE", drivetrain: "AWD", ...extra });
  test("hybrids and the Prime are a RAV4; the gas RAV4 isn't tracked", () => {
    expect(familyOf(rav())).toBe("rav4");
    expect(familyOf(rav({ model: "RAV4 Prime", fuel: "Plug-In Hybrid" }))).toBe("rav4");
    expect(familyOf(rav({ model: "RAV4", fuel: "Gasoline" }))).toBe(null);
  });
  test("a RAV4 passing every rule is still not a match", () => {
    expect(judge(rav())).toMatchObject({ ok: false, reason: "2 rows (for comparison)", family: "rav4" });
    expect(judge(rav({ drivetrain: "Front-wheel Drive" })).reason).toBe("not AWD");
  });
});
