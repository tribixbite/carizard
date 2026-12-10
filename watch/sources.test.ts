/**
 * Saved-page tests for every listing parser (watch/fixtures/, trimmed copies of real pages and API
 * responses captured 2026-12-08). A site redesign shows up here as a failure instead of a run that
 * quietly returns no cars.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  autotempestListing, autotraderListing, cargurusDetailsUrl, carmaxListing, drivewayListing, parseAutotraderPage, parseCargurusColour,
  parseEdmundsPage,
  type AutoTempestResult, type CarmaxItem, type DrivewayCar,
} from "./sources.ts";
import { parseCars, parseCarvana } from "./watch-listings.ts";

const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

describe("cars.com", () => {
  test("nationwide green search: cards parsed, carousel ad skipped, distance not assumed", () => {
    const ls = parseCars(fixture("carscom-green-us.html"), "GRR", "toyota-sienna-green-us", true);
    expect(ls.map((l) => l.vin)).toEqual(["5TDESKFC0NS041911", "5TDJRKEC1MS062311", "5TDBSKFCXSS188302"]);
    expect(ls[0]).toMatchObject({
      year: 2022, trim: "Platinum", miles: 75_711, allIn: 37_200, paint: "Green", drivetrain: "All-wheel Drive",
      distanceMi: 600, inRadius: false, cpo: false, sellerLoc: { city: "Albany", state: "NY", zip: "12206" },
      deal: { rating: "Great Deal", belowMarket: 1_063, site: "cars.com" },
    });
    expect(ls[2]).toMatchObject({ paint: "Cypress", cpo: true, seller: "Westbrook Toyota" });
  });

  test("local last page: cards after the \"You've seen all\" marker are outside the radius", () => {
    const ls = parseCars(fixture("carscom-local-lastpage.html"), "GRR", "toyota-sienna");
    expect(ls.map((l) => [l.distanceMi, l.inRadius])).toEqual([[98, true], [58, true], [124, false], [125, false]]);
    expect(ls[3]).toMatchObject({ vin: "5TDYSKFC8NS065869", paint: "Cypress", deal: { belowMarket: 1_760 } });
  });
});

test("Carvana tiles, delivery location and totals", () => {
  const r = parseCarvana(fixture("carvana-page.html"), "cv-sienna");
  expect(r.deliverTo).toBe("Haven, KS 67543");
  expect(r.listings.map((l) => [l.vin, l.year, l.miles, l.allIn])).toEqual([
    ["5TDKRKECXTS335300", 2026, 3_176, 42_990], ["5TDYZ3DC4HS855355", 2017, 104_978, 19_990], ["5TDYZ3DC8JS951253", 2018, 47_947, 31_590],
  ]);
});

describe("Autotrader", () => {
  const { cars, matches } = parseAutotraderPage(fixture("autotrader-green-us.html"));
  test("ld+json block and match count", () => {
    expect(matches).toBe(92);
    expect(cars).toHaveLength(3);
  });
  test("dealer and private-seller cars; nationwide cars without coordinates fail the radius", () => {
    const [dealer, priv] = cars.map((c) => autotraderListing(c, "GRR", "autotrader-sienna-green-us", 314, null, true)!);
    expect(dealer).toMatchObject({
      vin: "5TDCSKFC0SS178222", year: 2025, trim: "XLE Woodland Edition", miles: 14_828, price: 47_500, allIn: 47_814,
      colorGeneric: "green", interior: "Black", inRadius: false, sellerLoc: { city: "Youngstown", state: "OH", zip: "44512" },
    });
    expect(priv).toMatchObject({ seller: "Private seller (Fort Lauderdale, FL)", sellerLoc: { city: "Fort Lauderdale", state: "FL" } });
  });
  test("local search: distance from the dealer ZIP's coordinates", () => {
    const l = autotraderListing(cars[0], "GRR", "autotrader-sienna", 314, [41.03, -80.66], false)!;
    expect(l.inRadius).toBe(true);
    expect(l.distanceMi).toBeGreaterThan(280);
    expect(l.distanceMi).toBeLessThan(300);
  });
});

test("Edmunds cards: location, fees, market verdict, CPO and listing date", () => {
  const r = parseEdmundsPage(fixture("edmunds-page.html"), "GRR", 314);
  expect([r.total, r.perPage]).toEqual([118, 21]);
  expect(r.listings).toHaveLength(3);
  expect(r.listings[0]).toMatchObject({
    vin: "5TDYSKFC4RS130836", year: 2024, miles: 89_855, allIn: 38_305, paint: "Midnight Black Metallic", distanceMi: 39,
    sellerLoc: { city: "Plainwell", state: "MI" }, cpo: false, listedAt: "2026-10-19T12:00:00.000Z",
    deal: { rating: "fair price", belowMarket: -780 },
  });
  // "Fees not disclosed" gets the Michigan estimate.
  expect(r.listings[2]).toMatchObject({ price: 36_999, allIn: 37_313, deal: { belowMarket: 1_545 } });
});

describe("CarMax", () => {
  const items = JSON.parse(fixture("carmax-items.json")) as CarmaxItem[];
  test("rental history, listing date, no transfer quote", () => {
    expect(carmaxListing(items[0], 314)).toMatchObject({
      vin: "5TDYRKEC6SS240600", source: "CarMax", searchId: "carmax-sienna", origin: "GRR", inRadius: false, shipFrom: null,
      history: { personalUse: false, priorUse: ["Rental"] }, listedAt: "2026-12-04T13:19:31.539Z",
    });
  });
  test("transfer: exact fee added and the car ships", () => {
    expect(carmaxListing(items[1], 314)).toMatchObject({
      price: 41_998, allIn: 41_998 + 314 + 549, shipFrom: "Columbia, SC", shipPrice: 549, history: { oneOwner: true },
    });
  });
  test("pre-2021 Siennas are skipped", () => expect(carmaxListing(items[2], 314)).toBeNull());
});

test("AutoTempest (CarGurus) results", () => {
  const ls = (JSON.parse(fixture("autotempest-results.json")) as AutoTempestResult[]).map((r) => autotempestListing(r, "GRR", 314));
  expect(ls[0]).toMatchObject({
    vin: "5TDKRKEC4SS259054", source: "CarGurus", miles: 41_787, allIn: 38_312, distanceMi: 6,
    deal: { rating: "Good Deal", site: "CarGurus" }, sellerLoc: { city: "Grand Rapids", state: "MI" },
  });
});

test("CarGurus details page: exterior colour", () => {
  expect(parseCargurusColour(fixture("cargurus-details.html"))).toBe("Black");
  expect(cargurusDetailsUrl("https://www.cargurus.com/Cars/listing/465287958?sourceContext=autotempest&cgfv=0.81"))
    .toBe("https://www.cargurus.com/details/465287958");
  expect(cargurusDetailsUrl("https://www.ebay.com/itm/1")).toBeNull();
});

test("Driveway results: paint and shipping", () => {
  const ls = (JSON.parse(fixture("driveway-results.json")) as DrivewayCar[]).map(drivewayListing);
  expect(ls[0]).toMatchObject({ vin: "5TDESKFC2PS107538", trim: "Platinum", paint: "Black", allIn: 44_041, shipPrice: 690, shipFrom: "MI" });
});


test("JD Power VIN page: build record (5TDCSKFC0SS178222)", async () => {
  const { parseJdPower } = await import("./builds.ts");
  const b = parseJdPower(fixture("jdpower-vin.html"))!;
  expect(b).toMatchObject({ trimName: "Woodland Edition AWD 7-Passenger", msrp: 50_725, seats: 7, packages: ["Woodland Edition"],
    paint: { code: "6X5", name: "Cypress" }, interior: { code: "22", name: "Black" } });
  expect(b.options.map((o) => o.code)).toContain("59");
  expect(parseJdPower("<html></html>")).toBeNull();
});

test("Driveway CPO and listing date", () => {
  const l = drivewayListing((JSON.parse(fixture("driveway-results.json")) as DrivewayCar[])[2])!;
  expect(l).toMatchObject({ vin: "5TDYSKFC4TS277892", cpo: true });
  expect(l.listedAt).toMatch(/^20\d\d-/);
  expect(l.price).toBeLessThan(l.allIn);
});
