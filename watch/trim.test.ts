import { describe, expect, test } from "bun:test";
import { ownListingText, parseCarsInterior, resolveSiennaTrim, siennaAwdFromVin, siennaTrimFromText, SIENNA_GRADE } from "./trim.ts";

/** Markup shaped like a cars.com detail page: the listing's own sections plus reviews and other listings. */
const PAGE = `
<html><body>
<h1 class="listing-title">2024 Toyota Sienna</h1>
<section id="features-and-specs" class="features-and-specs"><dl><dt>Drivetrain</dt><dd>All-wheel Drive</dd></dl></section>
<section id="sellers-notes" trv=""><h2>Seller's notes</h2>
  <cars-line-clamp><div id="content"><slot></slot></div><!--?lit$1$-->
  Silver Clean CARFAX. 35/36 City/Highway MPG 2024 Toyota Sienna LE AWD CVT 2.5L I4 AWD, ABS brakes</cars-line-clamp>
</section>
<section id="consumer-reviews"><p>Traded my Sienna XLE for this and the Sienna Platinum is nicer.</p></section>
<div class="similar-vehicles"><a>2025 Toyota Sienna XSE</a><a>2023 Toyota Sienna Limited</a></div>
</body></html>`;

describe("ownListingText", () => {
  test("keeps the title, seller's notes and specs only", () => {
    const t = ownListingText(PAGE);
    expect(t).toContain("2024 Toyota Sienna LE AWD");
    expect(t).toContain("All-wheel Drive");
    expect(t).not.toContain("Platinum");
    expect(t).not.toContain("XSE");
    expect(t).not.toContain("Limited");
  });
});

describe("siennaTrimFromText", () => {
  test("reads the grade after 'Sienna' from the listing's own text", () => {
    expect(siennaTrimFromText(ownListingText(PAGE))).toBe("LE");
  });
  test("the whole page would be ambiguous, which is why it is scoped", () => {
    expect(siennaTrimFromText(PAGE.replace(/<[^>]+>/g, " "))).toBeNull();
  });
  test("skips words between Sienna and the grade", () => {
    expect(siennaTrimFromText("2023 Toyota Sienna Hybrid AWD XSE 7-Passenger")).toBe("XSE");
  });
  test("Woodland wins over its XLE base", () => {
    expect(siennaTrimFromText("Toyota Sienna XLE Woodland Edition, Sienna Woodland")).toBe("Woodland");
  });
  test("two different grades give no answer", () => {
    expect(siennaTrimFromText("Sienna XLE features at a Sienna LE price")).toBeNull();
  });
  test("XLE is not read as LE", () => {
    expect(siennaTrimFromText("2022 Toyota Sienna XLE")).toBe("XLE");
  });
});

describe("Sienna VIN decoding (Toyota Part 565 filings)", () => {
  // VINs and trims seen on cars.com/Carvana listings during this search.
  const known: [string, string][] = [
    ["5TDYSKFC5NS050245", "XLE"],
    ["5TDZSKFC8SS207587", "Limited"],
    ["5TDXSKFC7TS311447", "XSE"],
    ["5TDKSKFC9NS070827", "LE"],
    ["5TDESKFC5PS106383", "Platinum"],
    ["5TDASKFC8NS054145", "XLE Woodland Edition"],
    ["5TDDSKFC2NS073030", "XSE Plus"],
    ["5TDBSKFC6RS109234", "LE Plus"],
  ];
  for (const [vin, trim] of known) test(`${vin} → ${trim}`, () => expect(resolveSiennaTrim(vin, "").trim).toBe(trim));

  test("the VIN wins over a wrong listed trim, and the clash is noted", () => {
    const r = resolveSiennaTrim("5TDKSKFC9NS070827", "XLE");
    expect(r.trim).toBe("LE");
    expect(r.note).toContain('listed as "XLE"');
  });
  test("Woodland listed without its XLE base is not a clash", () => {
    expect(resolveSiennaTrim("5TDASKFC8NS054145", "Woodland Edition")).toMatchObject({ trim: "XLE Woodland Edition", note: "" });
  });
  test("the listed seat count is kept next to the VIN grade", () => {
    expect(resolveSiennaTrim("5TDXSKFC7TS311447", "XSE 7 Passenger").trim).toBe("XSE 7-Passenger");
  });
  test("code G has no grade on file: the listed trim is used", () => {
    expect(SIENNA_GRADE.G).toBeNull();
    expect(resolveSiennaTrim("5TDGSKFC0SS204240", "XSE 7 Passenger")).toMatchObject({ trim: "XSE 7 Passenger", source: "listing" });
  });
  test("code C maps to wanted grades only", () => {
    expect(resolveSiennaTrim("5TDCSKFC7PS083941", "").trim).toMatch(/Woodland/);
  });
  test("position 5 gives the drivetrain", () => {
    expect(siennaAwdFromVin("5TDYSKFC5NS050245")).toBe(true);
    expect(siennaAwdFromVin("5TDYRKEC5NS050245")).toBe(false);
  });
});

describe("cars.com detail interior", () => {
  test("reads interior_color from the page data", () => {
    expect(parseCarsInterior('{"exterior_color":"Blueprint","interior_color":"Black","mileage":1}')).toBe("Black");
    expect(parseCarsInterior('"interior_color":"Unknown"')).toBe(null);
    expect(parseCarsInterior("<html></html>")).toBe(null);
  });
});
