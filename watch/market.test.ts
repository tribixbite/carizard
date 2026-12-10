import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aggregateShades, parseFacets } from "./market.ts";
import { canonicalPaint } from "./paints.ts";
import type { Listing } from "./watch-listings.ts";

test("cars.com filter-panel counts (national used 2021+ Siennas, 2026-12-08)", () => {
  const f = parseFacets(readFileSync(join(import.meta.dir, "fixtures", "carscom-facets.html"), "utf8"));
  const count = (facet: string, value: string): number | undefined => f.find((r) => r.facet === facet && r.value === value)?.count;
  expect(count("exterior_color_slugs", "white")).toBe(917);
  expect(count("exterior_color_slugs", "green")).toBe(71);
  expect(count("exterior_color_slugs", "blue")).toBe(262);
  expect(count("drivetrain_slugs", "all_wheel_drive")).toBe(1_388);
  expect(count("cpo_program_slugs", "toyota")).toBe(443);
  expect(count("mileage_max", "10000")).toBe(528); // "528 vehicles"
  expect(count("convenience_features", "cooled_seats")).toBe(563);
  expect(f.some((r) => r.value === "all")).toBe(false); // "All exterior colors" has no count
});

test("paint text → Toyota paint and family", () => {
  const p = (raw: string | null, gen: string) => canonicalPaint(raw, gen);
  expect(p("Blueprint   8X8", "blue")).toEqual({ name: "Blueprint", family: "blue", code: "8X8" });
  expect(p("Cypress", "green").name).toBe("Cypress");
  expect(p("Wind Chill Prl", "white").name).toBe("Wind Chill Pearl");
  expect(p("Pearl", "white").name).toBe("Wind Chill Pearl");
  expect(p("Pearl", "red").name).toBe("Ruby Flare Pearl");
  expect(p("BLUE", "blue")).toEqual({ name: "Blue (not named)", family: "blue", code: null });
  expect(p(null, "cypress").name).toBe("Cypress"); // Edmunds puts the paint in the generic field
  expect(p("Heavy Metal", "gray").family).toBe("gray");
});

test("shade census aggregation: counts, AWD split and median price without $0 cards", () => {
  const car = (paint: string | null, year: number, drivetrain: string, price: number): Listing => ({
    vin: "X", source: "cars.com", searchId: "m", year, make: "Toyota", model: "Sienna", trim: "XLE", fuel: "Hybrid", drivetrain,
    colorGeneric: "blue", paint, miles: 1, price, allIn: price, priceNote: "", seller: "", distanceMi: 1, origin: "GRR", inRadius: false,
    url: "", img: null, seatImg: null, seatingCapacity: null, pending: false,
  });
  const rows = aggregateShades("blue", [
    car("Blueprint", 2023, "All-wheel Drive", 40_000), car("Blueprint 8X8", 2023, "All-wheel Drive", 42_000),
    car("Blueprint", 2023, "All-wheel Drive", 0), car("Blue", 2023, "Front-wheel Drive", 35_000),
  ]);
  expect(rows).toContainEqual({ colour: "blue", paint: "Blueprint", family: "blue", year: 2023, trim_group: "XLE", awd: 1, count: 3, median_price: 41_000 });
  expect(rows).toContainEqual({ colour: "blue", paint: "Blue (not named)", family: "blue", year: 2023, trim_group: "XLE", awd: 0, count: 1, median_price: 35_000 });
});
