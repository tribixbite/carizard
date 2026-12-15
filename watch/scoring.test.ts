/** The buyer's rules and the Sienna value score (watch-listings.ts). Dates are fixed for repeatability. */
import { describe, expect, test } from "bun:test";
import { applyBuild, buildSeatMaterial, searchCovers, historyPenalty, trimCreditGrade, isNewCar, judge, resaleDiscount, mergeHistory, mergeSightings, siennaValue, warrantyUse, type Listing } from "./watch-listings.ts";

const NOW = Date.UTC(2026, 11, 8); // 2026-12-08
const van = (extra: Partial<Listing> = {}): Listing => ({
  vin: "5TDYSKFC0MS000001", source: "cars.com", searchId: "toyota-sienna", year: 2021, make: "Toyota", model: "Sienna", trim: "XLE",
  fuel: "Hybrid", drivetrain: "All-wheel Drive", colorGeneric: "blue", paint: "Blueprint", miles: 70_000, price: 35_000, allIn: 35_000,
  priceNote: "", seller: "Some Honda", distanceMi: 20, origin: "GRR", inRadius: true, url: "https://x", img: null, seatImg: null,
  seatingCapacity: null, pending: false, ...extra,
});
const years = (y: number): number => (NOW - Date.UTC(y, 3, 1)) / (365.25 * 86_400_000); // from April 1 of the model year

describe("warranty use", () => {
  test("a 2021 at 70k: basic and powertrain used up by miles, hybrid parts by age", () => {
    const w = warrantyUse(van(), NOW);
    expect(w.map((x) => [x.name, x.penalty])).toEqual([["basic", 600], ["powertrain", 600], ["hybrid parts", Math.round(900 * years(2021) / 8)]]);
    expect(w[2].by).toBe("age");
  });
  test("coverage runs down smoothly across the old 36k gate", () => {
    const a = warrantyUse(van({ year: 2025, miles: 35_900 }), NOW)[0].penalty;
    const b = warrantyUse(van({ year: 2025, miles: 36_100 }), NOW)[0].penalty;
    expect(b - a).toBeLessThan(20);
    expect(b).toBe(600);
  });
  test("Toyota CPO: 12 mo/12k comprehensive (a third of basic) and powertrain to 7 yr/100k", () => {
    const w = warrantyUse(van({ cpo: true, seller: "Crown Toyota" }), NOW);
    expect(w[0].penalty).toBe(400);
    const left = Math.min(30_000 / 60_000, (7 - years(2021)) / 5);
    expect(w[1].penalty).toBe(Math.round(600 * (1 - left)));
  });
  test("a new car's warranties start at purchase", () => {
    expect(warrantyUse(van({ year: 2026, miles: 4, specs: { stockType: "New" } }), NOW).every((w) => w.penalty === 0)).toBe(true);
    expect(warrantyUse(van({ year: 2026, miles: 4 }), NOW).every((w) => w.penalty === 0)).toBe(true);
    expect(warrantyUse(van({ year: 2026, miles: 9_000 }), NOW)[0].penalty).toBeGreaterThan(0);
  });
  test("a titled used car with few miles is used: its warranty started at its first sale", () => {
    expect(warrantyUse(van({ year: 2026, miles: 27, source: "CarMax" }), NOW)[0].penalty).toBeGreaterThan(0);
    expect(warrantyUse(van({ year: 2026, miles: 10, specs: { stockType: "Used" } }), NOW)[0].penalty).toBeGreaterThan(0);
  });
  test("CPO credit needs a Toyota dealer, or Edmunds/Driveway's maker-CPO flag", () => {
    expect(warrantyUse(van({ cpo: true }), NOW)[0].penalty).toBe(600);
    expect(warrantyUse(van({ cpo: true, source: "Driveway", seller: "Driveway (Lithia dealer, WI)" }), NOW)[0].penalty).toBe(400);
  });
});

test("value score parts: tax, miles, warranty, age, history, ToyotaCare; paint doesn't count", () => {
  const l = van({ history: { noAccidents: true, oneOwner: true, cleanTitle: true, personalUse: true } });
  const v = siennaValue({ listing: l }, NOW);
  const warranty = warrantyUse(l, NOW).reduce((n, w) => n + w.penalty, 0);
  expect(v).toMatchObject({ tax: 2_100, mileCost: 8_400, ageCost: 6_370, history: 0, toyotaCare: 0, warranty });
  expect(v.effective).toBe(35_000 + 2_100 + 8_400 + warranty + 6_370);
  const n = siennaValue({ listing: van({ year: 2026, miles: 2, allIn: 50_000, specs: { stockType: "New" }, history: l.history }) }, NOW);
  expect(n).toMatchObject({ warranty: 0, ageCost: 0, toyotaCare: 350 });
  expect(n.effective).toBe(50_000 + 3_000 + 0 - 350);
  expect(siennaValue({ listing: van({ paint: "Midnight Black Metallic", colorGeneric: "black", history: l.history }) }, NOW).effective).toBe(v.effective);
});

describe("judge", () => {
  test("a matching van passes", () => expect(judge(van()).ok).toBe(true));
  test("any colour passes, on every model", () => {
    for (const [paint, colorGeneric] of [["Super White", "white"], ["Midnight Black Metallic", "black"], ["Cement", "gray"], [null, ""]] as const) {
      expect(judge(van({ paint, colorGeneric })).ok).toBe(true);
      expect(judge(van({ make: "Toyota", model: "Highlander Hybrid", trim: "XLE 7-Passenger", year: 2022, paint, colorGeneric })).ok).toBe(true);
    }
  });
  test("FWD, over 100k, over the cap, no price", () => {
    expect(judge(van({ drivetrain: "Front-wheel Drive" })).reason).toBe("not AWD");
    expect(judge(van({ miles: 100_500 })).reason).toBe("over 100k mi (hybrid warranty)");
    expect(judge(van({ allIn: 55_001 })).reason).toBe("price");
    expect(judge(van({ price: 0, allIn: 314 })).reason).toBe("no price");
  });
  test("distance: unknown and outside the radius fails unless the car ships", () => {
    expect(judge(van({ source: "Edmunds", distanceMi: null, inRadius: false })).reason).toBe("distance");
    expect(judge(van({ distanceMi: 140 })).reason).toBe("distance");
    expect(judge(van({ distanceMi: 140, shipFrom: "Chicago, IL" })).ok).toBe(true);
    expect(judge(van({ source: "Carvana", distanceMi: null })).ok).toBe(true);
  });
  test("Sienna grades: LE and Platinum out, an unresolved trim passes flagged", () => {
    expect(judge(van({ trim: "LE" })).reason).toBe("Sienna trim");
    expect(judge(van({ trim: "Platinum" })).reason).toBe("Sienna trim");
    expect(judge(van({ trim: "" })).trimNote).toBe("trim unknown");
  });
});

describe("mergeSightings", () => {
  test("a reachable sighting wins over a richer source that is out of reach", () => {
    const edmunds = van({ source: "Edmunds", distanceMi: 498, allIn: 47_309, sellerLoc: { city: "Toledo", state: "OH" } });
    const driveway = van({ source: "Driveway", distanceMi: null, shipFrom: "OH", shipPrice: 1_424, allIn: 48_644, paint: null, colorGeneric: "" });
    const l = mergeSightings([edmunds, driveway]);
    expect(l).toMatchObject({ source: "Driveway", allIn: 48_644, paint: "Blueprint", alsoOn: ["Edmunds"], sellerLoc: { state: "OH" } });
  });
  test("by source rank otherwise, never by search-centre distance across sources", () => {
    expect(mergeSightings([van({ source: "Edmunds", distanceMi: 5 }), van({ source: "Driveway", distanceMi: null, shipFrom: "MI" })]).source).toBe("Driveway");
    expect(mergeSightings([van({ source: "Autotrader", distanceMi: 5 }), van({ source: "cars.com", distanceMi: 60 })]).source).toBe("cars.com");
  });
  test("history merges with the cars.com flags", () => {
    expect(mergeSightings([van({ source: "CarMax", history: { noAccidents: null, oneOwner: true, cleanTitle: null, personalUse: null } })], { noAccidents: true }).history)
      .toMatchObject({ noAccidents: true, oneOwner: true });
  });
});

test("history penalties and merge rules", () => {
  expect(historyPenalty(van({ history: null })).usd).toBe(750);
  expect(historyPenalty(van({ history: { noAccidents: false, oneOwner: false, cleanTitle: null, personalUse: false, priorUse: ["Rental"] } })))
    .toEqual({ usd: 3_000 + 500 + 1_000, notes: ["accident (or no report)", "2+ owners", "rental"] });
  expect(mergeHistory([{ oneOwner: true }, { oneOwner: false, noAccidents: false }, { personalUse: true }, { priorUse: ["Fleet"] }]))
    .toEqual({ noAccidents: false, oneOwner: true, cleanTitle: null, personalUse: false, priorUse: ["Fleet"] });
  expect(mergeHistory([null, undefined])).toBeNull();
});

test("a build record fills a missing paint only with a real Toyota paint", () => {
  const build = (name: string, code: string) => ({ trimName: null, msrp: null, paint: { code, name }, interior: null, seats: 7, options: [], packages: [] });
  const gray = van({ paint: null, colorGeneric: "gray", source: "CarMax" });
  expect(applyBuild(gray, build("Special Color", "1L5"))).toBe(true); // the code still identifies Heavy Metal
  expect(gray.paint).toBe("Heavy Metal");
  const other = van({ paint: null, colorGeneric: "white" });
  expect(applyBuild(other, build("Premium Paint", "XX"))).toBe(false);
  expect(other.paint).toBeNull();
  const named = van({ paint: "Blueprint" });
  expect(applyBuild(named, build("Cypress", "6X5"))).toBe(false); // the listing's own Toyota paint stands
  expect(named.seatingCapacity).toBe(7);
});

describe("new cars", () => {
  test("cars.com's stock type decides; otherwise under 500 mi from a source that lists new cars", () => {
    expect(isNewCar(van({ year: 2026, miles: 900, specs: { stockType: "New" } }))).toBe(true);
    expect(isNewCar(van({ year: 2026, miles: 4, specs: { stockType: "Used" } }))).toBe(false);
    expect(isNewCar(van({ year: 2026, miles: 0 }))).toBe(true); // cars.com card without a stock type
    expect(isNewCar(van({ year: 2026, miles: 0, source: "CarGurus" }))).toBe(true);
    for (const source of ["CarMax", "Carvana", "Driveway", "Autotrader", "Edmunds"] as const) {
      expect(isNewCar(van({ year: 2026, miles: 10, source }))).toBe(false);
    }
    expect(isNewCar(van({ year: 2026, miles: 600 }))).toBe(false);
  });
});

test("resale discount by model year: the table, 0 past its newest year, $1,000 a year before its oldest", () => {
  expect([2027, 2026, 2025, 2021, 2020].map(resaleDiscount)).toEqual([0, 0, 2_340, 6_370, 7_370]);
});

describe("grade credit", () => {
  test("the market premium over an XLE comes off the value score", () => {
    const xle = siennaValue({ listing: van({ trim: "XLE" }) }, NOW), ltd = siennaValue({ listing: van({ trim: "Limited" }) }, NOW);
    expect(xle.trimCredit).toBe(0);
    expect(ltd.trimCredit).toBe(3_450);
    expect(ltd.effective).toBe(xle.effective - 3_450);
  });
  test("the grade is read from the trim text", () => {
    expect(trimCreditGrade("Woodland Edition")).toBe("Woodland");
    expect(trimCreditGrade("XSE 7-Passenger")).toBe("XSE");
    expect(trimCreditGrade("")).toBe(null);
  });
});

describe("build-record seat material", () => {
  const opt = (name: string) => ({ group: "Seating", code: "", name });
  test("one stated material is used; several say nothing", () => {
    expect(buildSeatMaterial({ options: [opt("SofTex Seat Trim"), opt("Front Heated Bucket Seats")] })).toBe("SofTex leatherette");
    expect(buildSeatMaterial({ options: [opt("Leather Seat Trim"), opt("Leather Seat Material")] })).toBe("leather");
    expect(buildSeatMaterial({ options: [opt("Fabric Seat Trim"), opt("Leather Seat Trim")] })).toBe(null);
    expect(buildSeatMaterial(null)).toBe(null);
  });
});

describe("searchCovers", () => {
  test("retired searches no longer cover their cars; running ones do", () => {
    expect(searchCovers("cv-sienna-green")).toBe(false);
    expect(searchCovers("toyota-sienna-green-us@GRR")).toBe(false);
    expect(searchCovers("toyota-sienna-2027-new-us@GRR")).toBe(false);
    expect(searchCovers("cv-rav4")).toBe(true);
    expect(searchCovers("toyota-sienna@GRR")).toBe(true);
  });
});
