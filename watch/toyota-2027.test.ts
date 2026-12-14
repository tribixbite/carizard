import { describe, expect, test } from "bun:test";
import { carLink, reconcile, renderReports, wanted, type ApiVehicle, type Sighting, type TrackerState } from "./toyota-2027.ts";

const v = (vin: string, extra: Partial<ApiVehicle> = {}): ApiVehicle => ({
  vin, year: 2027, inventoryStatus: "Vehicle is in build phase. Estimated availability 01/05/27 - 01/16/27.", isPreSold: false,
  grade: "XSE", distance: 10, dealerCd: "21065", dealerMarketingName: "Toyota of Grand Rapids",
  dealerWebsite: "https://www.toyotaofgrandrapids.com", isSmartPath: true,
  price: { advertizedPrice: 57_360, totalMsrp: 57_360 }, extColor: { colorCd: "01H5", marketingName: "Cement" },
  intColor: { marketingName: "Black SofTex" }, drivetrain: { code: "AWD" }, options: [], ...extra,
});
const sight = (x: ApiVehicle, mi = 10): [string, Sighting] => [x.vin, { v: x, dist: { GRR: mi } }];
const fresh = (): TrackerState => ({ runs: 0, failStreak: 0, failAlerted: false, cars: {} });
let h = 0;
const t = () => new Date(Date.UTC(2026, 11, 14) + h++ * 600_000).toISOString();

describe("wanted", () => {
  const base = { grade: "XSE", paint: "Cement", paintCd: "01H5", dist: { GRR: 40 } };
  test("XSE/Woodland in Cement, Blueprint or Storm Cloud within 80 mi", () => {
    expect(wanted(base)).toBe(true);
    expect(wanted({ ...base, grade: "Woodland Edition", paint: "Storm Cloud", paintCd: "01L6" })).toBe(true);
    expect(wanted({ ...base, paint: "Blueprint", paintCd: "08X8", dist: { DTW: 79 } })).toBe(true);
  });
  test("other grades, paints or distances are not", () => {
    expect(wanted({ ...base, grade: "XLE" })).toBe(false);
    expect(wanted({ ...base, paint: "Midnight Black Metallic", paintCd: "0218" })).toBe(false);
    expect(wanted({ ...base, dist: { GRR: 81, DTW: 120 } })).toBe(false);
  });
});

describe("reconcile", () => {
  test("the baseline run alerts nothing; a later new wanted car alerts once", () => {
    const s = fresh();
    expect(reconcile(s, new Map([sight(v("A"))]), t())).toEqual([]);
    expect(s.cars.A.alertedAt).toBe("baseline");
    expect(reconcile(s, new Map([sight(v("A")), sight(v("B"))]), t())).toEqual(["B"]);
    expect(reconcile(s, new Map([sight(v("A")), sight(v("B"))]), t())).toEqual([]);
  });

  test("a pre-sold wanted car alerts only when the pre-sale falls through", () => {
    const s = fresh();
    reconcile(s, new Map(), t());
    expect(reconcile(s, new Map([sight(v("P", { isPreSold: true }))]), t())).toEqual([]);
    expect(s.cars.P.status).toBe("presold");
    expect(reconcile(s, new Map([sight(v("P"))]), t())).toEqual(["P"]);
    expect(s.cars.P.presoldAt).toBeUndefined();
  });

  test("gone after 3 missed runs, back if listed again; prices recorded on change", () => {
    const s = fresh();
    reconcile(s, new Map([sight(v("G"))]), t());
    for (let i = 0; i < 2; i++) reconcile(s, new Map(), t());
    expect(s.cars.G.status).toBe("available");
    reconcile(s, new Map(), t());
    expect(s.cars.G.status).toBe("gone");
    reconcile(s, new Map([sight(v("G", { price: { advertizedPrice: 56_000, totalMsrp: 57_360 } }))]), t());
    expect(s.cars.G).toMatchObject({ status: "available", missedRuns: 0 });
    expect(s.cars.G.prices.map((p) => p.price)).toEqual([57_360, 56_000]);
  });

  test("reports list every car with its status", () => {
    const s = fresh();
    reconcile(s, new Map([sight(v("R1")), sight(v("R2", { grade: "XLE", isPreSold: true }), 90)]), t());
    const { md, csv } = renderReports(s);
    expect(md).toContain("1 available, 1 pre-sold, 0 gone");
    expect(csv.split("\n")[1]).toContain("R1");
  });
});

test("carLink uses the dealer's SmartPath page when it has one", () => {
  expect(carLink({ vin: "X", dealerCd: "21065", dealerWebsite: "https://www.toyotaofgrandrapids.com", isSmartPath: true }))
    .toBe("https://smartpath.toyotaofgrandrapids.com/inventory/details?source=t3&dealerCd=21065&vin=X&type=new");
  expect(carLink({ vin: "X", dealerCd: "1", dealerWebsite: "https://www.example.com/", isSmartPath: false })).toBe("https://www.example.com");
});
