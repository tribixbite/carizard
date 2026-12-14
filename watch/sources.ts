/**
 * Listing sources beyond cars.com and Carvana, Sienna only for now (the ranking and Discord posts
 * are Sienna-only). Each returns Listings in watch-listings.ts's shape; every page parser is a pure
 * function so the saved-page tests (sources.test.ts, watch/fixtures/) catch a site redesign.
 * Verified 2026-12-07/08:
 *  - AutoTempest's results feed: CarGurus, TrueCar and eBay Motors listings as JSON (sites "ot"
 *    and "eb"). Requests carry a SHA-256 token built with a constant from AutoTempest's own
 *    front-end bundle; if they rotate it, requests fail and the search is reported as an error.
 *  - Autotrader: search page through headless Chromium (curl gets Akamai's block page); listings
 *    come from its schema.org ld+json block. Distance is computed from the dealer's ZIP. Also
 *    searched nationwide for green Siennas (one page holds them all).
 *  - Driveway (Lithia): public JSON search API; every car ships, with its fee in the data.
 *  - Edmunds: through a dedicated LAN phone's real Chrome over adb-forwarded DevTools; includes
 *    CarMax's national stock with transfer to Michigan.
 *  - CarMax: its own search API, called from a carmax.com tab in the same phone Chrome (Akamai
 *    blocks curl). Nationwide stock with the exact transfer fee to the Grand Rapids (Kentwood)
 *    store, the listing date, colour, single-owner and rental/fleet history.
 * Checked in the phone's Chrome 2026-12-07 and not used: TrueCar (ignores the radius, card
 * distances don't match its listings, and its bot check blocked the second page load; it added
 * no qualifying Sienna), KBB (Autotrader's inventory again), toyotacertified.com (its only new
 * VINs were FWD). Also not used: CarGurus direct (same data as AutoTempest), Facebook Marketplace
 * (ignores filters), Vroom (closed).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { curlGet } from "./builds.ts";
import { canonicalPaint } from "./paints.ts";
import type { Listing, Origin } from "./watch-listings.ts";

/** What the watcher passes in, so this module doesn't import its runtime (which runs main()). */
export interface SourceEnv {
  fetchDom: (url: string) => Promise<string>;
  log: (m: string) => void;
  zips: Record<Origin, string>;
  radiusMi: number;
  priceCap: number;
  /** Michigan doc + CVR fee estimate, added when a dealer's price excludes fees. */
  feeEstimate: number;
  userAgent: string;
  /** The LAN phone's Chrome, opened on first use and shared by Edmunds and CarMax for the run. */
  phone: () => Promise<PhoneChrome>;
}

/**
 * One source's run: its listings plus the search keys ("id@GRR", or "id" for searches without a
 * centre) that succeeded or failed. A search lands in `ok` only when it was read completely (no
 * page cap hit), because inventory.ts counts a listing missing from an ok search toward "gone".
 */
export interface SourceRun { listings: Listing[]; ok: string[]; errors: string[] }

const SIENNA_YEAR_MIN = 2021;
/**
 * Per-site request constants copied from the sites' own web bundles (AutoTempest's token salt,
 * Driveway's API gateway key). They aren't the user's secrets, but they are kept out of the public
 * repository: env AUTOTEMPEST_SECRET / DRIVEWAY_KEY, else watch/site-keys.json (gitignored,
 * {"autotempest": "...", "driveway": "..."}). A source whose constant is missing is skipped.
 */
const SITE_KEYS_PATH = join(import.meta.dir, "site-keys.json");
const siteKeys = (): { autotempest?: string; driveway?: string } =>
  existsSync(SITE_KEYS_PATH) ? JSON.parse(readFileSync(SITE_KEYS_PATH, "utf8")) : {};
const AUTOTEMPEST_SECRET = process.env.AUTOTEMPEST_SECRET ?? siteKeys().autotempest ?? "";
const DRIVEWAY_KEY = process.env.DRIVEWAY_KEY ?? siteKeys().driveway ?? "";
/** AutoTempest site codes worth querying: "ot" = CarGurus + TrueCar + others, "eb" = eBay Motors. */
const AUTOTEMPEST_SITES = ["ot", "eb"];
const AUTOTEMPEST_MAX_PAGES = 10;
const AUTOTEMPEST_SOURCE: Record<string, Listing["source"]> = { cgu: "CarGurus", tc: "TrueCar", eb: "eBay" };
const DRIVEWAY_URL = `https://api-gateway.driveway.com/search-mgmt/v1/search/results?key=${DRIVEWAY_KEY}`;
const DRIVEWAY_PAGE = 100;
/** Driveway sorts nearest first and shipping grows with distance; 300 covers the useful part. */
const DRIVEWAY_MAX_PAGES = 3;
const ZIP_CACHE_PATH = join(import.meta.dir, "zip-cache.json");
/** Search centres (approximate ZIP centroids), so the buyer's ZIPs aren't sent to the geocoder. */
export const ORIGIN_COORDS: Record<Origin, [number, number]> = { GRR: [42.94, -85.61], DTW: [42.21, -83.35] };

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const num = (s: unknown): number => Number(String(s ?? "").replace(/[^\d.]/g, "")) || 0;

/** A Listing with the fields every source shares filled in. */
function listing(p: Pick<Listing, "vin" | "source" | "searchId" | "year" | "trim" | "miles" | "allIn" | "url"> & Partial<Listing>): Listing {
  return {
    make: "Toyota", model: "Sienna", fuel: "Hybrid", drivetrain: null, colorGeneric: "", paint: null,
    price: p.allIn, priceNote: "", seller: "", distanceMi: null, origin: null, inRadius: true,
    img: null, seatImg: null, seatingCapacity: null, pending: false, ...p,
  };
}

// ---------------------------------------------------------------- ZIP distance

let zipCache: Record<string, [number, number] | null> | null = null;

/** Latitude/longitude of a US ZIP via zippopotam.us, cached in watch/zip-cache.json. */
async function zipCoords(zip: string): Promise<[number, number] | null> {
  zipCache ??= existsSync(ZIP_CACHE_PATH) ? JSON.parse(readFileSync(ZIP_CACHE_PATH, "utf8")) : {};
  const z = zip.slice(0, 5);
  if (z in zipCache!) return zipCache![z];
  try {
    const r = await fetch(`https://api.zippopotam.us/us/${z}`, { signal: AbortSignal.timeout(10_000) });
    const j = r.ok ? ((await r.json()) as { places?: { latitude: string; longitude: string }[] }) : null;
    const p = j?.places?.[0];
    zipCache![z] = p ? [Number(p.latitude), Number(p.longitude)] : null;
  } catch { return null; } // network trouble: don't cache, retry next run
  writeFileSync(ZIP_CACHE_PATH, JSON.stringify(zipCache));
  return zipCache![z];
}

/** Straight-line miles between two points (haversine). */
export function milesBetween([la1, lo1]: [number, number], [la2, lo2]: [number, number]): number {
  const rad = Math.PI / 180, R = 3958.8;
  const a = Math.sin(((la2 - la1) * rad) / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(((lo2 - lo1) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ---------------------------------------------------------------- AutoTempest (CarGurus, TrueCar, eBay)

export interface AutoTempestResult {
  vin?: string; year?: string; trim?: string; price?: string; mileage?: string; dealerName?: string;
  distance?: number; location?: string; url?: string; img?: string; backendSitecode?: string; sellerType?: string;
  /** CarGurus' rating ("Great Deal", "Fair Deal", …) or false. */
  dealGauge?: string | false;
}

/** One results page; the token is sha256(decoded query string + the bundle's constant). */
async function autotempestPage(env: SourceEnv, zip: string, site: string, searchAfter: string): Promise<{ results: AutoTempestResult[]; searchAfter: unknown[] }> {
  const qs = new URLSearchParams([
    ["drive", "awd"], ["make", "toyota"], ["model", "sienna"], ["minyear", String(SIENNA_YEAR_MIN)],
    ["radius", String(env.radiusMi)], ["originalradius", String(env.radiusMi)], ["zip", zip], ["maxprice", String(env.priceCap)],
    ["search_origin", "web"], ["sort", "best_match"], ["sites", site], ["rpp", "50"], ["searchAfter", searchAfter],
  ]).toString();
  const token = createHash("sha256").update(decodeURIComponent(qs.replace(/\+/g, "%20")) + AUTOTEMPEST_SECRET).digest("hex");
  // curl, not fetch: Cloudflare challenges Bun's fetch here since 2026-12-09 (HTTP 403 "Just a moment…").
  const r = await curlGet(`https://www.autotempest.com/queue-results?${qs}&token=${token}`, env.userAgent, { "X-Requested-With": "XMLHttpRequest" }, 60);
  if (r.status !== 200) throw new Error(`AutoTempest HTTP ${r.status}`);
  const j = JSON.parse(r.body) as { results?: AutoTempestResult[]; searchAfter?: unknown[]; errors?: unknown[] };
  if (j.errors?.length) throw new Error(`AutoTempest: ${JSON.stringify(j.errors).slice(0, 200)}`);
  return { results: j.results ?? [], searchAfter: j.searchAfter ?? [] };
}

/** One AutoTempest result as a Listing; null for cars.com rows (searched directly) and bad VINs. */
export function autotempestListing(r: AutoTempestResult, origin: Origin, feeEstimate: number): Listing | null {
  const vin = (r.vin ?? "").toUpperCase();
  // cars.com ("cm") is searched directly; dealer-typo VINs can't be decoded or deduped.
  if (!VIN_RE.test(vin) || r.backendSitecode === "cm" || !r.url) return null;
  const price = num(r.price);
  const site = AUTOTEMPEST_SOURCE[r.backendSitecode ?? ""] ?? "AutoTempest";
  return listing({
    vin, source: site, searchId: "autotempest-sienna",
    year: num(r.year), trim: r.trim ?? "", miles: num(r.mileage),
    price, allIn: price + feeEstimate, priceNote: `+$${feeEstimate} est. fees (undisclosed)`,
    seller: `${r.dealerName ?? r.sellerType ?? "Seller"}${r.location ? ` (${r.location})` : ""}`,
    sellerLoc: r.location ? { city: r.location.split(",")[0]?.trim(), state: r.location.split(",")[1]?.trim() } : null,
    distanceMi: r.distance != null ? Math.round(r.distance) : null, origin, url: r.url, img: r.img ?? null,
    deal: r.dealGauge ? { rating: r.dealGauge, belowMarket: null, site } : null,
  });
}

export async function searchAutotempest(env: SourceEnv): Promise<SourceRun> {
  if (!AUTOTEMPEST_SECRET) { env.log(`AutoTempest: no site key (watch/site-keys.json); skipped`); return { listings: [], ok: [], errors: [] }; }
  const run: SourceRun = { listings: [], ok: [], errors: [] };
  for (const origin of Object.keys(env.zips) as Origin[]) {
    const id = "autotempest-sienna";
    try {
      let complete = true;
      for (const site of AUTOTEMPEST_SITES) {
        let after = "[]";
        for (let p = 0; ; p++) {
          if (p === AUTOTEMPEST_MAX_PAGES) { complete = false; env.log(`${id}@${origin}: page cap hit on site ${site}`); break; }
          const page = await autotempestPage(env, env.zips[origin], site, after);
          for (const r of page.results) {
            const l = autotempestListing(r, origin, env.feeEstimate);
            if (l) run.listings.push(l);
          }
          if (!page.results.length || !page.searchAfter.length) break;
          after = JSON.stringify(page.searchAfter);
          await Bun.sleep(1_500);
        }
      }
      if (complete) run.ok.push(`${id}@${origin}`);
    } catch (e) { run.errors.push(`${id}@${origin}`); env.log(`ERROR ${id}@${origin}: ${(e as Error).message}`); }
  }
  return run;
}

// ---------------------------------------------------------------- Autotrader

export interface SchemaCar {
  vehicleIdentificationNumber?: string; name?: string; vehicleModelDate?: number; driveWheelConfiguration?: string;
  color?: string; vehicleInteriorColor?: string; image?: string; sku?: number; description?: string;
  mileageFromOdometer?: { value?: string };
  offers?: { price?: string; url?: string; seller?: { name?: string; address?: { addressLocality?: string; addressRegion?: string; postalCode?: string } } };
}

const AUTOTRADER_CITY: Record<Origin, string> = { GRR: "grand-rapids-mi", DTW: "detroit-mi" };
/** Autotrader serves at most this many cards per page (numRecords). */
const AUTOTRADER_PAGE = 100;

/** Cars in an Autotrader results page's ld+json block, and the "N Matches" total. */
export function parseAutotraderPage(html: string): { cars: SchemaCar[]; matches: number } {
  const block = /<script[^>]*data-cmp="listingsCollectionSchema"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!block) throw new Error("Autotrader: no listings block (blocked or layout changed)");
  const cars = ((JSON.parse(block) as { about?: { offers?: { itemOffered?: SchemaCar[] } } }).about?.offers?.itemOffered) ?? [];
  const matches = Number(/([\d,]+) Matches/.exec(html)?.[1]?.replace(/,/g, "") ?? cars.length);
  return { cars, matches };
}

/**
 * One Autotrader car as a Listing. `coords` is the dealer ZIP's location (null when unknown);
 * private sellers carry no address, only "Location: City, ST." in the description.
 */
export function autotraderListing(c: SchemaCar, origin: Origin, searchId: string, feeEstimate: number, coords: [number, number] | null, national: boolean): Listing | null {
  const vin = (c.vehicleIdentificationNumber ?? "").toUpperCase();
  if (!VIN_RE.test(vin) || !c.offers?.url) return null;
  const addr = c.offers.seller?.address;
  const descLoc = /Location: ([^,.]+), ([A-Z]{2})/.exec(c.description ?? "");
  const city = addr?.addressLocality ?? descLoc?.[1], state = addr?.addressRegion ?? descLoc?.[2];
  const price = num(c.offers.price);
  return listing({
    vin, source: "Autotrader", searchId, year: c.vehicleModelDate ?? 0,
    trim: (c.name ?? "").replace(/^.*?\bSienna\b\s*/i, ""), miles: num(c.mileageFromOdometer?.value),
    price, allIn: price + feeEstimate, priceNote: `+$${feeEstimate} est. fees (undisclosed)`,
    drivetrain: c.driveWheelConfiguration ?? null, colorGeneric: (c.color ?? "").toLowerCase(),
    interior: c.vehicleInteriorColor ?? null,
    cpo: /^Certified\b/i.test(c.name ?? "") ? true : null,
    seller: `${c.offers.seller?.name ?? (addr ? "Dealer" : "Private seller")}${city ? ` (${city}, ${state ?? ""})` : ""}`,
    sellerLoc: city || state ? { city, state, zip: addr?.postalCode } : null,
    distanceMi: coords ? Math.round(milesBetween(ORIGIN_COORDS[origin], coords)) : null, origin,
    // A nationwide search proves nothing about distance; an unknown one must not pass the radius rule.
    inRadius: !national,
    url: c.offers.url, img: c.image ?? null,
  });
}

/** Autotrader searches: AWD Siennas around each centre, plus every green 2021+ Sienna nationwide. */
const AUTOTRADER_SEARCHES: { id: string; origin: Origin; national: boolean; params: (env: SourceEnv, o: Origin) => Record<string, string> }[] = [
  ...(["GRR", "DTW"] as Origin[]).map((origin) => ({
    id: "autotrader-sienna", origin, national: false,
    params: (env: SourceEnv, o: Origin) => ({ zip: env.zips[o], searchRadius: String(env.radiusMi), maxPrice: String(env.priceCap), driveGroup: "AWD4WD" }),
  })),
  { id: "autotrader-sienna-green-us", origin: "GRR", national: true, params: (env, o) => ({ zip: env.zips[o], searchRadius: "0", extColorsSimple: "GREEN" }) },
];

export async function searchAutotrader(env: SourceEnv): Promise<SourceRun> {
  const run: SourceRun = { listings: [], ok: [], errors: [] };
  for (const s of AUTOTRADER_SEARCHES) {
    const key = `${s.id}@${s.origin}`;
    try {
      const qs = new URLSearchParams({ ...s.params(env, s.origin), startYear: String(SIENNA_YEAR_MIN), numRecords: String(AUTOTRADER_PAGE), firstRecord: "0" });
      const path = s.national ? "" : `/${AUTOTRADER_CITY[s.origin]}`;
      const { cars, matches } = parseAutotraderPage(await env.fetchDom(`https://www.autotrader.com/cars-for-sale/used-cars/toyota/sienna${path}?${qs}`));
      for (const c of cars) {
        const zip = c.offers?.seller?.address?.postalCode;
        const l = autotraderListing(c, s.origin, s.id, env.feeEstimate, zip ? await zipCoords(zip) : null, s.national);
        if (l) run.listings.push(l);
      }
      if (matches > AUTOTRADER_PAGE) env.log(`${key}: ${matches} matches, only the first ${AUTOTRADER_PAGE} read`);
      else run.ok.push(key);
    } catch (e) { run.errors.push(key); env.log(`ERROR ${key}: ${(e as Error).message}`); }
  }
  return run;
}

// ---------------------------------------------------------------- Driveway

export interface DrivewayCar {
  vin?: string; year?: number; make?: string; model?: string; trim?: string; mileage?: number;
  price?: number; priceWithFees?: number; shippingFee?: number; exteriorColor?: { name?: string }; interiorColor?: { name?: string };
  /** "USED" or "CPO". */
  condition?: string;
  /** When the car went into Driveway's inventory (its listing date). */
  inventoryDate?: string;
  dealership?: { state?: string }; image?: { heroUrl?: string }; vehicleId?: string; availability?: { purchasePending?: boolean };
}

/** One Driveway car as a Listing; null when it isn't a Sienna or lacks a VIN. */
export function drivewayListing(c: DrivewayCar): Listing | null {
  const vin = (c.vin ?? "").toUpperCase();
  if (!VIN_RE.test(vin) || !/sienna/i.test(c.model ?? "") || !c.vehicleId) return null;
  const ship = c.shippingFee ?? null;
  return listing({
    vin, source: "Driveway", searchId: "driveway-sienna", year: c.year ?? 0, trim: (c.trim ?? "").replace(/^Hyb(rid)?\s+/i, ""),
    // price = asking price before fees (as on the other sources); all-in adds the dealer's fees and shipping.
    miles: c.mileage ?? 0, price: c.price ?? c.priceWithFees ?? 0, allIn: (c.priceWithFees ?? 0) + (ship ?? 0),
    priceNote: `price with dealer fees + $${(ship ?? 0).toLocaleString("en-US")} shipping`,
    colorGeneric: (c.exteriorColor?.name ?? "").toLowerCase(), paint: c.exteriorColor?.name ?? null,
    interior: c.interiorColor?.name ?? null,
    cpo: c.condition ? c.condition.toUpperCase() === "CPO" : null, listedAt: c.inventoryDate ?? null,
    seller: `Driveway (Lithia dealer, ${c.dealership?.state ?? "?"})`, shipFrom: c.dealership?.state ?? "?", shipPrice: ship,
    sellerLoc: c.dealership?.state ? { state: c.dealership.state } : null,
    url: `https://www.driveway.com/shop/vehicle/${c.vehicleId}`, img: c.image?.heroUrl ?? null,
    pending: Boolean(c.availability?.purchasePending),
  });
}

export async function searchDriveway(env: SourceEnv): Promise<SourceRun> {
  if (!DRIVEWAY_KEY) { env.log(`Driveway: no site key (watch/site-keys.json); skipped`); return { listings: [], ok: [], errors: [] }; }
  const run: SourceRun = { listings: [], ok: [], errors: [] };
  const id = "driveway-sienna";
  try {
    let complete = false;
    for (let p = 0; p < DRIVEWAY_MAX_PAGES; p++) {
      const body = {
        filters: { vehicleConditions: ["USED", "CPO"], yearRange: { from: SIENNA_YEAR_MIN, to: new Date().getFullYear() + 2 },
          priceWithFeesRange: { from: 0, to: env.priceCap }, driveTypes: ["AWD"] },
        vehicleConditions: ["USED", "CPO"], includeSimilar: false,
        pagination: { items: DRIVEWAY_PAGE, skip: p * DRIVEWAY_PAGE },
        // makeModels filters are ignored by the API, so search by text and keep Siennas below.
        searchTerm: "toyota sienna", sort: "DISTANCE_NEAREST", userLocation: { postalCode: env.zips.GRR, state: "MI" },
      };
      const r = await fetch(DRIVEWAY_URL, {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
        headers: { "content-type": "application/json", origin: "https://www.driveway.com", "User-Agent": env.userAgent },
      });
      if (!r.ok) throw new Error(`Driveway HTTP ${r.status}`);
      const j = (await r.json()) as { exactMatch?: { results?: DrivewayCar[]; pageInfo?: { totalItems?: number } } };
      const results = j.exactMatch?.results ?? [];
      for (const c of results) {
        const l = drivewayListing(c);
        if (l) run.listings.push(l);
      }
      const total = j.exactMatch?.pageInfo?.totalItems ?? 0;
      if (results.length < DRIVEWAY_PAGE || (p + 1) * DRIVEWAY_PAGE >= total) { complete = true; break; }
    }
    // Driveway is read nearest-first up to DRIVEWAY_MAX_PAGES; the far tail is never read, so a
    // capped run still counts as ok for the cars it covers (they sort before the cut every time).
    if (!complete) env.log(`${id}: more than ${DRIVEWAY_MAX_PAGES * DRIVEWAY_PAGE} results, nearest read`);
    run.ok.push(id);
  } catch (e) { run.errors.push(id); env.log(`ERROR ${id}: ${(e as Error).message}`); }
  return run;
}

// ---------------------------------------------------------------- LAN phone Chrome (Edmunds, CarMax)

/**
 * A dedicated LAN phone whose real Chrome loads pages that block headless browsers (Edmunds,
 * CarMax). Its DevTools socket is forwarded over adb; WATCH_PHONE_SERIAL overrides the device.
 */
const PHONE_SERIAL = process.env.WATCH_PHONE_SERIAL ?? "192.168.0.55:5555";
/**
 * Second adb server used when the shared one keeps the phone "offline" after this box rejoined
 * Wi-Fi (disconnect/connect doesn't clear it; a fresh server does). Other sessions use the shared
 * server, so it is never killed. The second server forwards to its own local port.
 */
const SPARE_ADB_PORT = 5038;
const CDP_PORTS = { shared: 9333, spare: 9334 } as const;
let adbServer: keyof typeof CDP_PORTS = "shared";

/** Run adb against the phone on the current server; resolves with stdout, rejects on a non-zero exit. */
async function adb(...args: string[]): Promise<string> {
  const server = adbServer === "spare" ? ["-P", String(SPARE_ADB_PORT)] : [];
  const p = Bun.spawn(["adb", ...server, "-s", PHONE_SERIAL, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`adb ${args.join(" ")}: ${err.trim() || out.trim()}`);
  return out;
}

/** adb without a device selector (connect/disconnect), on the given server; exit status ignored. */
async function adbHost(server: keyof typeof CDP_PORTS, ...args: string[]): Promise<string> {
  const p = Bun.spawn(["adb", ...(server === "spare" ? ["-P", String(SPARE_ADB_PORT)] : []), ...args], { stdout: "pipe", stderr: "pipe" });
  const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return out;
}

const forward = () => adb("forward", `tcp:${CDP_PORTS[adbServer]}`, "localabstract:chrome_devtools_remote");

/**
 * Forward the phone's Chrome DevTools socket, recovering an "offline"/missing device: first a
 * disconnect/connect on the shared server, then the spare server. Returns the local CDP port.
 */
async function connectPhone(log: (m: string) => void): Promise<number> {
  try { await forward(); return CDP_PORTS[adbServer]; } catch (e) { log(`phone: ${(e as Error).message}; reconnecting`); }
  if (adbServer === "shared") {
    await adbHost("shared", "disconnect", PHONE_SERIAL);
    await adbHost("shared", "connect", PHONE_SERIAL);
    await Bun.sleep(3_000);
    try { await forward(); return CDP_PORTS.shared; } catch (e) { log(`phone: still ${(e as Error).message}; trying the spare adb server on ${SPARE_ADB_PORT}`); }
    adbServer = "spare";
  }
  await adbHost("spare", "connect", PHONE_SERIAL);
  await Bun.sleep(3_000);
  await forward();
  return CDP_PORTS.spare;
}

/** Page loader on the phone's Chrome; close() leaves the tab blank and closes it. */
export interface PhoneChrome {
  /** Load a page and return its HTML once it stops growing. */
  load: (url: string) => Promise<string>;
  /** GET a same-origin JSON API from a tab on `pageUrl` (loaded first if the tab is elsewhere). */
  getJson: <T>(pageUrl: string, apiPath: string) => Promise<T>;
  /**
   * Run `fn(arg)` inside a tab on `pageUrl` (loaded first if the tab is on another origin), for
   * APIs that need the page's own scripts, e.g. toyota.com's bot-manager token.
   */
  evaluate: <T, A>(pageUrl: string, fn: (arg: A) => Promise<T>, arg: A) => Promise<T>;
  close: () => Promise<void>;
}

/**
 * Close every blank tab in the phone's Chrome. The `am start … about:blank` that wakes Chrome
 * opens a new tab each time, and nothing closed them: 26 had piled up by 2026-12-14. Only
 * about:blank tabs are touched.
 */
async function closeBlankTabs(port: number): Promise<void> {
  try {
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) })).json() as { id: string; type: string; url: string }[];
    for (const t of tabs) {
      if (t.type === "page" && t.url === "about:blank") await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`, { signal: AbortSignal.timeout(5_000) });
    }
  } catch { /* best effort: a leftover tab costs memory, not correctness */ }
}

/** Open one tab in the phone's Chrome (starting Chrome if needed). */
export async function openPhoneChrome(log: (m: string) => void): Promise<PhoneChrome> {
  const port = await connectPhone(log);
  const alive = () => fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
  if (!(await alive())) {
    await adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "about:blank", "com.android.chrome");
    await Bun.sleep(5_000);
    if (!(await alive())) throw new Error(`Chrome DevTools not reachable on ${PHONE_SERIAL}`);
  }
  await closeBlankTabs(port);
  const { default: puppeteer } = await import("/data/data/com.termux/files/home/git/termux-tools/kitesurf-mcp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js");
  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null, protocolTimeout: 120_000 });
  const page = await browser.newPage();
  const load = async (url: string): Promise<string> => {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
    // Results render after load; wait until the document stops growing (max ~60 s).
    let last = 0;
    for (let i = 0; i < 12; i++) {
      await Bun.sleep(5_000);
      const n = await page.evaluate(() => document.documentElement.outerHTML.length);
      if (n === last && n > 50_000) break;
      last = n;
    }
    return page.content();
  };
  /** Put the tab on `pageUrl` unless it is already on that origin. */
  const onOrigin = async (pageUrl: string): Promise<void> => {
    if (new URL(page.url() === "about:blank" ? "about:blank" : page.url()).origin !== new URL(pageUrl).origin) {
      await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await Bun.sleep(8_000); // let the bot manager's script set its cookies
    }
  };
  return {
    load,
    async getJson<T>(pageUrl: string, apiPath: string): Promise<T> {
      await onOrigin(pageUrl);
      const [status, text] = await page.evaluate(async (p: string) => {
        const r = await fetch(p, { headers: { accept: "application/json" } });
        return [r.status, await r.text()] as [number, string];
      }, apiPath);
      if (status !== 200) throw new Error(`HTTP ${status} ${apiPath.slice(0, 80)}`);
      return JSON.parse(text) as T;
    },
    async evaluate<T, A>(pageUrl: string, fn: (arg: A) => Promise<T>, arg: A): Promise<T> {
      await onOrigin(pageUrl);
      return await page.evaluate(fn as (a: unknown) => Promise<T>, arg) as T;
    },
    async close(): Promise<void> {
      await page.goto("about:blank").catch(() => undefined);
      await page.close().catch(() => undefined);
      browser.disconnect();
    },
  };
}

/** Every schema.org object carrying a VIN in the page's ld+json blocks, by VIN. */
function ldVehicles(html: string): Map<string, Record<string, any>> {
  const out = new Map<string, Record<string, any>>();
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let stack: unknown[];
    try { stack = [JSON.parse(m[1])]; } catch { continue; }
    while (stack.length) {
      const x = stack.pop();
      if (Array.isArray(x)) stack.push(...x);
      else if (x && typeof x === "object") {
        const o = x as Record<string, any>;
        const vin = String(o.vehicleIdentificationNumber ?? "").toUpperCase();
        if (VIN_RE.test(vin) && !out.has(vin)) out.set(vin, o);
        stack.push(...Object.values(o));
      }
    }
  }
  return out;
}

const htmlText = (s: string): string =>
  s.replace(/<[^>]+>/g, " | ").replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").replace(/(\|\s*)+/g, "| ");

/**
 * CarMax's transfer fee isn't on Edmunds; $1,999 was the highest CarMax quote seen (2026-12-07).
 * Only used when the CarMax source itself (exact fee) didn't list the car this run.
 */
const CARMAX_TRANSFER_EST_USD = 1_999;
const EDMUNDS_MAX_PAGES = 8;

/** One Edmunds results page: its listings (card text joined to the ld+json) and the stated total. */
export function parseEdmundsPage(html: string, origin: Origin, feeEstimate: number): { listings: Listing[]; total: number; perPage: number } {
  if (/Access Denied|Pardon Our Interruption/i.test(/<title>([^<]*)/.exec(html)?.[1] ?? "")) throw new Error("Edmunds bot wall");
  const cars = ldVehicles(html);
  const total = Number(/([\d,]+) listings/.exec(htmlText(html))?.[1]?.replace(/,/g, "") ?? cars.size);
  const body = html.replace(/<script[\s\S]*?<\/script>/g, "");
  // Card text runs from a VIN's link to the next VIN's link, in page order.
  const at = [...cars.keys()].map((v) => [body.indexOf(`/vin/${v}/`), v] as const).filter(([i]) => i >= 0).sort((a, b) => a[0] - b[0]);
  const listings = at.map(([i, vin], k) => {
    const c = cars.get(vin)!;
    // Card text without element boundaries: "Located in Plainwell , MI / 39 miles away", "fair price".
    const card = htmlText(body.slice(i, k + 1 < at.length ? at[k + 1][0] : i + 15_000)).replace(/\s*\|\s*/g, " ");
    const located = /Located in (.+?) , ([A-Z]{2}) \/ ([\d,]+) miles? away/.exec(card);
    // Local cards may give only "29 mi away".
    const away = located?.[3] ?? /([\d,]+) mi away/.exec(card)?.[1];
    const transfer = /Transfer available from ([A-Z]{2}) to MI/.exec(card);
    const carmax = /CarMax/i.test(card);
    // "Inc. dealer fees" / "No additional fees" vs "Fees not disclosed".
    const feesIncluded = /No additional fees|Inc\. dealer fees/i.test(card);
    const dealRating = /\b(great|good|fair|high) price\b/i.exec(card)?.[1];
    const cpo = /Certified Pre-Owned: (Yes|No)\b/i.exec(card)?.[1];
    const since = /Listed since: (\d\d)-(\d\d)-(\d{4})/.exec(card);
    const dealGap = /\$([\d,]+) (below|above) market/.exec(card);
    const price = num(c.offers?.price);
    const ship = transfer ? CARMAX_TRANSFER_EST_USD : 0;
    const drive = typeof c.driveWheelConfiguration === "object" ? c.driveWheelConfiguration?.name : c.driveWheelConfiguration;
    const year = num(c.vehicleModelDate);
    return listing({
      vin, source: "Edmunds", searchId: "edmunds-sienna", year, trim: String(c.name ?? "").replace(/^.*?\bSienna\b\s*/i, ""),
      miles: num(c.mileageFromOdometer?.value), price,
      allIn: price + (feesIncluded ? 0 : feeEstimate) + ship,
      priceNote: (feesIncluded ? "dealer fees included (Edmunds)" : `+$${feeEstimate} est. fees (undisclosed)`)
        + (transfer ? `; +$${ship.toLocaleString("en-US")} est. CarMax transfer` : ""),
      // Edmunds gives only Toyota's paint name; the generic colour is its family, as on cars.com.
      drivetrain: drive ?? null, paint: c.color || null, colorGeneric: c.color ? canonicalPaint(c.color, null).family : "",
      interior: typeof c.vehicleInteriorColor === "string" ? c.vehicleInteriorColor : null,
      cpo: cpo ? cpo.toLowerCase() === "yes" : null,
      listedAt: since ? `${since[3]}-${since[1]}-${since[2]}T12:00:00.000Z` : null,
      seller: `${carmax ? "CarMax" : "Dealer"}${located ? ` (${located[1]}, ${located[2]})` : ""}`,
      sellerLoc: located ? { city: located[1], state: located[2] } : null,
      // A card with no distance (out-of-area delivery cars show up in a 100-mile search) can't pass the radius on trust.
      distanceMi: away ? num(away) : null, origin, inRadius: Boolean(away),
      shipFrom: transfer ? (located ? `${located[1]}, ${located[2]}` : transfer[1]) : null, shipPrice: null,
      deal: dealRating || dealGap ? {
        rating: dealRating ? `${dealRating} price` : "", site: "Edmunds",
        belowMarket: dealGap ? num(dealGap[1]) * (dealGap[2] === "below" ? 1 : -1) : null,
      } : null,
      url: `https://www.edmunds.com/toyota/sienna/${year}/vin/${vin}/`,
      img: typeof c.image === "string" ? c.image : null,
    });
  });
  return { listings, total, perPage: cars.size };
}

/**
 * Edmunds through the phone's Chrome (Akamai blocks curl and headless Chromium). Besides local
 * dealers it carries CarMax's national stock marked "Transfer available from XX to MI", which is
 * accepted as shippable with CARMAX_TRANSFER_EST_USD added.
 */
export async function searchEdmunds(env: SourceEnv): Promise<SourceRun> {
  const run: SourceRun = { listings: [], ok: [], errors: [] };
  const id = "edmunds-sienna";
  let chrome: PhoneChrome;
  try { chrome = await env.phone(); } catch (e) {
    run.errors.push(...(Object.keys(env.zips) as Origin[]).map((o) => `${id}@${o}`));
    env.log(`ERROR ${id}: ${(e as Error).message}`);
    return run;
  }
  for (const origin of Object.keys(env.zips) as Origin[]) {
    try {
      let pages = 1, complete = true;
      for (let page = 1; page <= pages; page++) {
        const qs = new URLSearchParams({
          make: "toyota", model: "toyota|sienna", inventorytype: "used,cpo", year: `${SIENNA_YEAR_MIN}-*`,
          radius: String(env.radiusMi), zip: env.zips[origin], price: `*-${env.priceCap}`, drivetrain: "all wheel drive",
          ...(page > 1 ? { pagenumber: String(page) } : {}),
        });
        const r = parseEdmundsPage(await chrome.load(`https://www.edmunds.com/inventory/srp.html?${qs}`), origin, env.feeEstimate);
        run.listings.push(...r.listings);
        if (page === 1) {
          const need = Math.ceil(r.total / Math.max(r.perPage, 1));
          pages = Math.min(need, EDMUNDS_MAX_PAGES);
          if (need > EDMUNDS_MAX_PAGES) { complete = false; env.log(`${id}@${origin}: ${r.total} listings, first ${EDMUNDS_MAX_PAGES} pages read`); }
        }
        await Bun.sleep(3_000);
      }
      if (complete) run.ok.push(`${id}@${origin}`);
    } catch (e) { run.errors.push(`${id}@${origin}`); env.log(`ERROR ${id}@${origin}: ${(e as Error).message}`); }
  }
  return run;
}

// ---------------------------------------------------------------- CarGurus colour

/**
 * Exterior colour from a CarGurus details page ("Exterior color | Black | Interior color"); null
 * when the page doesn't state it. AutoTempest's feed has no colour, and CarGurus' mobile listing
 * page only shows it behind "View full listing details", which is /details/<listing id>.
 */
export function parseCargurusColour(html: string): string | null {
  const text = htmlText(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")).replace(/\s*\|\s*/g, " ");
  const c = /Exterior color (.+?) Interior color/i.exec(text)?.[1]?.trim();
  return c && c.length < 40 ? c : null;
}

/** The CarGurus details-page URL for a listing URL (/Cars/listing/<id> or /details/<id>), else null. */
export const cargurusDetailsUrl = (url: string): string | null => {
  const id = /cargurus\.com\/(?:Cars\/listing|details)\/(\d+)/.exec(url)?.[1];
  return id ? `https://www.cargurus.com/details/${id}` : null;
};

// ---------------------------------------------------------------- CarMax

export interface CarmaxItem {
  stockNumber: number; vin: string; year: number; make: string; model: string; trim?: string | null;
  basePrice: number; mileage: number; storeName?: string; storeCity?: string; stateAbbreviation?: string;
  distance?: number; transferFee?: number | null; transferType?: string; isTransferable?: boolean;
  isReserved?: boolean; isSaleable?: boolean; exteriorColor?: string | null; interiorColor?: string | null;
  driveTrain?: string | null; engineType?: string | null; lastMadeSaleableDate?: string | null;
  highlights?: string[]; priorUseDescriptions?: { name: string }[]; features?: string[]; heroImageUrl?: string | null;
}

/** CarMax store the transfer fees are quoted to: Grand Rapids (Kentwood), ZIP 49512. */
const CARMAX_HOME_ZIP = "49512";
const CARMAX_PAGE = 100;
const CARMAX_MAX_PAGES = 10;

/** One CarMax car as a Listing; null for pre-2021 cars (other generations) and bad VINs. */
export function carmaxListing(c: CarmaxItem, feeEstimate: number): Listing | null {
  const vin = (c.vin ?? "").toUpperCase();
  if (!VIN_RE.test(vin) || c.year < SIENNA_YEAR_MIN) return null;
  const local = c.transferType !== "shipping-from" && (c.distance ?? 0) < 1;
  // Transferable without a quote: the highest quote seen stands in (CARMAX_TRANSFER_EST_USD).
  const fee = local ? 0 : c.transferFee ?? (c.isTransferable ? CARMAX_TRANSFER_EST_USD : null);
  const estimated = !local && c.transferFee == null && Boolean(c.isTransferable);
  const priorUse = (c.priorUseDescriptions ?? []).map((p) => p.name);
  const where = `${c.storeCity ?? c.storeName ?? "?"}, ${c.stateAbbreviation ?? "?"}`;
  return listing({
    vin, source: "CarMax", searchId: "carmax-sienna", year: c.year, make: c.make, model: c.model, trim: c.trim ?? "",
    fuel: c.engineType ?? "Hybrid", drivetrain: c.driveTrain ?? null,
    colorGeneric: (c.exteriorColor ?? "").toLowerCase(), paint: null, interior: c.interiorColor ?? null,
    miles: c.mileage, price: c.basePrice,
    allIn: c.basePrice + feeEstimate + (fee ?? 0),
    priceNote: `+$${feeEstimate} est. fees` + (local ? "; at the Kentwood store" : fee != null ? `; +$${fee.toLocaleString("en-US")} transfer to Kentwood${estimated ? " (est.)" : ""}` : "; not transferable"),
    seller: `CarMax ${c.storeName ?? where}`, sellerLoc: { city: c.storeCity, state: c.stateAbbreviation },
    // Distance is from the Kentwood store, ~6 mi from the GRR centre.
    distanceMi: Math.round(c.distance ?? 0), origin: "GRR", inRadius: local,
    shipFrom: !local && c.isTransferable ? where : null, shipPrice: estimated ? null : fee,
    cpo: false, listedAt: c.lastMadeSaleableDate ?? null,
    history: {
      noAccidents: null, cleanTitle: null,
      oneOwner: c.highlights?.includes("singleOwner") ? true : null,
      personalUse: priorUse.length ? false : null, priorUse,
    },
    specs: { carmaxStock: c.stockNumber, features: c.features ?? [], highlights: c.highlights ?? [] },
    url: `https://www.carmax.com/car/${c.stockNumber}`, img: c.heroImageUrl ?? null,
    pending: Boolean(c.isReserved),
  });
}

/** CarMax's nationwide Sienna stock (all colours and drivetrains; the criteria filter later). */
export async function searchCarmax(env: SourceEnv): Promise<SourceRun> {
  const run: SourceRun = { listings: [], ok: [], errors: [] };
  const id = "carmax-sienna@GRR"; // listings carry origin GRR (distances are from the Kentwood store)
  try {
    const chrome = await env.phone();
    let total = Infinity;
    for (let p = 0; p * CARMAX_PAGE < total; p++) {
      if (p === CARMAX_MAX_PAGES) throw new Error(`more than ${CARMAX_MAX_PAGES * CARMAX_PAGE} cars; raise CARMAX_MAX_PAGES`);
      const qs = new URLSearchParams({
        uri: "/cars/toyota/sienna", skip: String(p * CARMAX_PAGE), take: String(CARMAX_PAGE), zipCode: CARMAX_HOME_ZIP,
        radius: "radius-nationwide", shipping: "-1", sort: "20",
      });
      const j = await chrome.getJson<{ items?: CarmaxItem[]; totalCount?: number }>("https://www.carmax.com/cars/toyota/sienna", `/cars/api/search/run?${qs}`);
      total = j.totalCount ?? 0;
      for (const c of j.items ?? []) {
        const l = carmaxListing(c, env.feeEstimate);
        if (l) run.listings.push(l);
      }
      if (!j.items?.length) break;
      await Bun.sleep(1_500);
    }
    run.ok.push(id);
  } catch (e) { run.errors.push(id); env.log(`ERROR ${id}: ${(e as Error).message}`); }
  return run;
}
