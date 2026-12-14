/**
 * Hourly replacement-vehicle watcher.
 *
 * Runs the searches behind the criteria in README.md. cars.com goes through
 * headless Chromium (it 403s curl and Kitesurf; Chromium with a normal mobile UA passes). Carvana
 * goes through the local Kitesurf engine over CDP (Chromium's --dump-dom never finishes on
 * Carvana's pages). Filters each listing against the buyer's criteria and folds the run into the
 * persistent inventory (watch/inventory.json; see inventory.ts for the missing/gone rules). Writes
 * LISTINGS-WATCH.md (with photos) to the repo root and the phone's Download folder (plus a
 * timestamped snapshot in Download/car-watch/ whenever something changed), the filterable
 * Download/car-watch/inventory.html, a Termux notification for new matches and price drops, and a
 * Discord post (webhook URL in watch/discord-webhook.url, gitignored) only when the Sienna ranking
 * changed: new, cheaper or sold Siennas, or the top of the ranking moved.
 *
 * Every run is also recorded in the sales history (watch/history.db, see history.ts): each VIN's
 * specs, each listing episode from first sighting to sale/delisting, and price/mileage changes,
 * exported as Download/car-watch/listings-history.csv with the report Download/car-watch/analysis.md.
 * Green Siennas are tracked nationwide (any price, trim or drivetrain) for that history, and each
 * one listed or sold is named in the Discord post.
 *
 * Usage:  env -u BUN_BINARY_PATH bun watch/watch-listings.ts [--no-notify] [--no-discord] [--discord-now]
 *         [--only=carscom|carvana|extra] [--page-only] [--edmunds] [--history-flags] [--market]
 * Sources: cars.com and Carvana (all models); AutoTempest (CarGurus/TrueCar/eBay), Autotrader,
 * Driveway, CarMax and Edmunds (CarMax and Edmunds via a LAN phone's Chrome) for Siennas (watch/sources.ts).
 * Cron:   watch/run-watch.sh (adds PATH, a lock and logging).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
// puppeteer-core ships with the kitesurf MCP wrapper; only its CDP client is used here.
import puppeteer from "/data/data/com.termux/files/home/git/termux-tools/kitesurf-mcp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js";
import { buildOf, fetchBuilds, type Build } from "./builds.ts";
import { openHistory, recordHistory, type RunSummary } from "./history.ts";
import { canonicalPaint } from "./paints.ts";
import { equipmentFor, type Equipment } from "./reference.ts";
import {
  aggregateShades, CARS_COLOURS, MARKET_EVERY_MS, MARKET_SCOPES, parseFacets, saveFacets, saveShades, SHADES_EVERY_MS,
} from "./market.ts";
import { writeAnalysis } from "./analyze.ts";
import {
  DROP_NOTIFY_USD, GONE_AFTER_MISSES, HEALTH_ALERT_AFTER, isListed, lastPrice, loadInventory, rankMove, reconcile, saveInventory,
  searchKey, unhealthy, updateHealth, type Changes, type Inventory, type InvItem,
} from "./inventory.ts";
import type { PageData, PageRow } from "./inventory-page.ts";
import {
  cargurusDetailsUrl, openPhoneChrome, parseCargurusColour, searchAutotempest, searchAutotrader, searchCarmax, searchDriveway, searchEdmunds, type PhoneChrome, type SourceEnv,
} from "./sources.ts";
import {
  cachedInterior, decodeVins, fetchViaEdge, fetchViaFirecrawl, interiorDue, notesDue, parseCarsInterior, ownListingText, recordNotes, resolveOtherTrim, resolveSiennaTrim,
  saveCache, siennaAwdFromVin, siennaTrimFromText, vpicOf,
} from "./trim.ts";

// ---------------------------------------------------------------- configuration

const REPO = join(import.meta.dir, "..");
/** Pre-inventory state file; read once to seed inventory.json, then no longer written. */
const LEGACY_STATE_PATH = join(import.meta.dir, "state.json");
const INVENTORY_PATH = join(import.meta.dir, "inventory.json");
/** Self-contained, filterable inventory page (data inlined), copied to the phone too. */
const PAGE_PATH = join(import.meta.dir, "inventory.html");
const PAGE_SCRIPT = join(import.meta.dir, "inventory-page.ts");
const OUT_PATH = join(REPO, "LISTINGS-WATCH.md");
/** Latest result, always overwritten, in the phone's Download folder. */
const PHONE_COPY = "/data/data/com.termux/files/home/storage/shared/Download/LISTINGS-WATCH.md";
/** Runs that find new listings or price drops also leave a timestamped snapshot here. */
const PHONE_SNAPSHOT_DIR = "/data/data/com.termux/files/home/storage/shared/Download/car-watch";
const PHONE_PAGE = join(PHONE_SNAPSHOT_DIR, "inventory.html");
/**
 * A private shortlist (markdown) whose VINs are marked 📄 in the report; optional, outside this
 * repository (WATCH_CURATED_DOC, set by run-watch.sh when the file exists).
 */
const CURATED_DOC = process.env.WATCH_CURATED_DOC ?? "";
/** Sales history database (gitignored) and its exports in the phone's Download/car-watch. */
const HISTORY_DB = join(import.meta.dir, "history.db");
const HISTORY_CSV = join(PHONE_SNAPSHOT_DIR, "listings-history.csv");
const ANALYSIS_MD = join(PHONE_SNAPSHOT_DIR, "analysis.md");
/** Colours read from CarGurus details pages by VIN (gitignored); failures are retried after a day. */
const COLOUR_CACHE_PATH = join(import.meta.dir, "colour-cache.json");
/** CarGurus details pages loaded per run at most (each takes ~20 s on the phone). */
const COLOUR_FILL_PER_RUN = 6;
/** cars.com history-filter results by VIN (gitignored), so the slow filter passes run every few hours. */
const HISTORY_FLAGS_PATH = join(import.meta.dir, "history-flags.json");
const CHROME = "/data/data/com.termux/files/usr/bin/chromium-browser";
const CHROME_PROFILE = join(import.meta.dir, ".chrome-profile");
const KITESURF_CLI = "/data/data/com.termux/files/home/git/termux-tools/kitesurf-mcp/bin/kitesurf.ts";
const KITESURF_WS = "ws://127.0.0.1:8787/devtools/browser";
/** Kitesurf got HTTP 429 from Carvana after ~2 quick page loads; space them out. */
const CARVANA_GAP_MS = 20_000;
/** cars.com and Carvana both serve the bot wall to HeadlessChrome; a normal phone UA passes. */
const USER_AGENT =
  "Mozilla/5.0 (Linux; Android 15; SM-S938U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";

const ZIPS = { GRR: "49506", DTW: "48242" } as const;
export type Origin = keyof typeof ZIPS;
const RADIUS_MI = 100;
/** cars.com serves 24 cards per page and ignores page_size (which can also trip its bot wall). */
const CARS_PAGE_SIZE = 24;
/** Pages fetched per search at most (240 listings); a larger total is logged. */
const CARS_MAX_PAGES = 10;
/**
 * Which sighting of a VIN to keep when several sources list it: lower wins (after mergeSightings
 * prefers a sighting within reach). cars.com, Carvana and CarMax carry exact fees, Driveway its
 * fees plus shipping, Autotrader a generic colour, Edmunds no dealer name or shipping,
 * AutoTempest's CarGurus/TrueCar/eBay feed no colour at all. No two sources share a rank, so the
 * kept sighting (and its price basis) doesn't flip with search-centre distances.
 */
const SOURCE_RANK: Record<Listing["source"], number> = {
  "cars.com": 0, CarMax: 1, Carvana: 2, Driveway: 3, Autotrader: 4, Edmunds: 5, CarGurus: 6, TrueCar: 7, eBay: 8, AutoTempest: 9,
};
/**
 * cars.com's vehicle-history filters (query parameter → flag). Each is run as its own copy of a
 * history-enabled search every HISTORY_EVERY_MS: a VIN in the filtered results has the flag; one
 * in the unfiltered results (inside the radius) but not the filtered ones doesn't, or its report
 * doesn't say. A flag once seen true stays true, so a car skipped by a shifting page is corrected
 * by the next pass.
 */
const HISTORY_FILTERS = { no_accidents: "noAccidents", one_owner: "oneOwner", clean_title: "cleanTitle", personal_use: "personalUse" } as const;
const HISTORY_EVERY_MS = 6 * 3_600_000;
/**
 * Value-score additions for vehicle history (estimates of the resale/repair exposure, not quotes).
 * "Unknown" (no cars.com history pass covers the VIN) is charged the accident penalty times the
 * ~25% of checked green Siennas that weren't accident-free (17 of 71, 2026-12-08).
 */
const HISTORY_PENALTY = { accident: 3_000, accidentUnknown: 750, notOneOwner: 500, notPersonalUse: 1_000, titleNotClean: 10_000 } as const;
/**
 * Toyota Certified Used Vehicles (Gold): a 12-month/12,000-mile comprehensive warranty from the
 * certified purchase, and powertrain to 7 years/100,000 miles from first use
 * (toyota.com/owners/warranty-owners-manuals, checked 2026-12-08). Counted for a CPO car at a
 * Toyota dealer, or flagged CPO by Edmunds or Driveway (both filter on maker programmes; Driveway's
 * is an assumption, see toyotaCpo).
 */
const TOYOTA_CPO = { comprehensive: { miles: 12_000, years: 1 }, powertrain: { miles: 100_000, years: 7 } } as const;
/**
 * Warranty clocks start at the in-service date, which listings don't give: assume April 1 of the
 * model year, the middle of a model year's sales (roughly October to September).
 */
const IN_SERVICE_MONTH = 3; // April (0-based)
/** Below this many miles a listing that doesn't state new or used counts as an unsold new car. */
const NEW_CAR_MILES = 500;
/** Sources that only list used (titled) cars, however few miles: CarMax, Carvana, Driveway, and
 * the used-only Autotrader and Edmunds searches. */
const USED_ONLY_SOURCES: ReadonlySet<Listing["source"]> = new Set(["CarMax", "Carvana", "Driveway", "Autotrader", "Edmunds"]);
/** Michigan sales tax, charged on top of every all-in price; the value score compares after tax. */
const MI_SALES_TAX = 0.06;
/**
 * Resale discount of each model year against a 2026 at equal miles, grade and seller: the year
 * terms of the asking-price model refitted on used cars only (Fable audit, 2026-12-09). Before,
 * a flat $900 per year undercharged age by about $1,000 for a 2023–24 against a 2026.
 * A year newer than the table counts 0; one older adds RESALE_PER_OLDER_YEAR per year past it.
 * TODO: refresh from analyze.ts's used-only model once 2027s are listed in numbers.
 */
const RESALE_BY_MODEL_YEAR: Readonly<Record<number, number>> = { 2026: 0, 2025: 2_340, 2024: 3_020, 2023: 3_690, 2022: 5_550, 2021: 6_370 };
const RESALE_PER_OLDER_YEAR = 1_000;
/**
 * ToyotaCare (2 yr / 25k mi scheduled maintenance) comes with a new car only; credited to new
 * cars at about the price of Toyota's prepaid maintenance for that span (Fable audit, 2026-12-09).
 */
const TOYOTACARE_USD = 350;
/**
 * What the market asks for each wanted grade over an otherwise equal XLE (AWD-only price model,
 * 323 used Siennas, R² 0.92, 2026-12-10: XSE +$1,714 ±585, Woodland +$2,247 ±843, Limited +$3,438
 * ±764 at 95%), rounded to $50. The value score credits it, so a Limited isn't ranked as an XLE
 * that costs more. It also covers the Limited's leather, which comes with the grade.
 * TODO: refresh from analyze.ts's AWD model alongside RESALE_BY_MODEL_YEAR.
 */
const TRIM_CREDIT: Readonly<Record<string, number>> = { XLE: 0, XSE: 1_700, Woodland: 2_250, Limited: 3_450 };
/** Paint names that make a Sienna "green" for the nationwide green tracker. */
const GREEN = /green|cypress/i;
/** Edmunds (via the LAN phone's Chrome, ~11 min) runs at most this often; --edmunds forces it. */
const EDMUNDS_EVERY_MS = 3 * 3_600_000;
/** Shipping estimate for a shippable cars.com listing that doesn't state its fee. */
const SHIP_ESTIMATE_USD = 1_500;
const CAP_ALL_IN = 55_000;
/** A listed price below this is a placeholder ("call for price"), not a price. */
const NO_PRICE_BELOW_USD = 1_000;
/** Michigan doc fee ($280) + CVR fee (~$34), added when a dealer hides its fees. */
const MI_FEE_ESTIMATE = 314;
/** Wanted Sienna grades. Platinum and LE are out; a listing with no trim is kept and flagged. */
const SIENNA_TRIMS = /\b(xle|xse|woodland|limited)\b/i;
/** Paint the buyer wants on a Sienna; any other colour can be repainted or wrapped. */
const BLUE_GREEN = /blue|green|cypress|sapphire|atlantis|ocean gem|lunar rock/i;
/** Discord webhook URL lives outside git; the env var wins when set. */
const DISCORD_URL_PATH = join(import.meta.dir, "discord-webhook.url");
/**
 * Value ranking: all-in with tax + this per mile driven (the used-only price model's slope,
 * $0.117/mi on 2026-12-09) + the used-up share of each Toyota warranty (below) + the model year's
 * resale discount (RESALE_BY_MODEL_YEAR) + history + REPAINT_USD when the paint isn't blue or
 * green − TOYOTACARE_USD for a new car − the grade's TRIM_CREDIT. The miles and year terms estimate what the car gives up
 * at resale; the warranty term is the repair exposure on top.
 */
const VALUE_PER_MILE = 0.12;
/**
 * Toyota new-vehicle warranties, each ending at its miles or years, whichever comes first, and
 * what full coverage is worth to the buyer. The value score adds each one's used-up share: the
 * larger of miles used and time used. Hybrid components (8 yr / 100k) are the last gate: a Sienna
 * past SIENNA_MAX_MILES is rejected outright. (The hybrid battery itself is covered 10 yr / 150k
 * on 2021+ models.)
 * The values total $2,100, about what Toyota's Platinum service agreement costs for a 2–3-year-old
 * Sienna ($2,070–2,406 in owner quotes, Fable audit 2026-12-09). Until then they totalled $8,500,
 * about four times that, on top of an asking price that already discounts lost coverage; that
 * overstated new and nearly-new cars' lead by roughly $4,000.
 */
const WARRANTY_GATES = [
  { name: "basic", miles: 36_000, years: 3, penalty: 600 },
  { name: "powertrain", miles: 60_000, years: 5, penalty: 600 },
  { name: "hybrid parts", miles: 100_000, years: 8, penalty: 900 },
] as const;
const SIENNA_MAX_MILES = 100_000;
/**
 * Penalty for paint that isn't blue or green: a full respray or wrap of a minivan plus a margin for
 * preferring factory blue/green (estimate, not a quote).
 */
const REPAINT_USD = 8_000;
/** Lines in the ranked Sienna list of each Discord post; a change in this top slice triggers a post. */
const DISCORD_RANK_LINES = 15;
/** Discord allows 10 embeds per message: one ranking embed plus up to 9 new/cheaper cars. */
const DISCORD_MAX_CAR_EMBEDS = 9;

interface CarsSearch {
  slug: string; make: string; yearMin: number;
  /** Search id (listing searchId); defaults to the slug. */
  id?: string;
  /** Nationwide (run once, distances from the GRR ZIP), no price cap, used stock unless `stock` says new, optionally one colour slug. */
  national?: { color?: string; stock?: "new" | "used" };
  /** Result pages read at most (default CARS_MAX_PAGES). */
  maxPages?: number;
  /** Also run cars.com's history filters on this search every HISTORY_EVERY_MS. */
  history?: boolean;
}
const CARS_SEARCHES: CarsSearch[] = [
  { make: "toyota", slug: "toyota-sienna", yearMin: 2021, history: true },
  // Every green 4th-generation Sienna in the US, for the sales history (the criteria apply later).
  { make: "toyota", slug: "toyota-sienna", yearMin: 2021, id: "toyota-sienna-green-us", national: { color: "green" }, history: true },
  // Every new 2027 Sienna in the US, any price, as comparables for a dealer negotiation (2026-12-11).
  // The local search's $55k cap and cheapest-first page limit left out most of them; 262 listed then.
  { make: "toyota", slug: "toyota-sienna", yearMin: 2027, id: "toyota-sienna-2027-new-us", national: { stock: "new" }, maxPages: 25 },
  { make: "toyota", slug: "toyota-highlander_hybrid", yearMin: 2020 },
  { make: "toyota", slug: "toyota-grand_highlander_hybrid", yearMin: 2025 },
  { make: "hyundai", slug: "hyundai-santa_fe_hev", yearMin: 2025 },
  { make: "subaru", slug: "subaru-ascent", yearMin: 2025 },
  // For comparison only (COMPARE_ONLY).
  { make: "toyota", slug: "toyota-rav4_hybrid", yearMin: 2021 },
  { make: "toyota", slug: "toyota-rav4_prime", yearMin: 2021 },
  // cars.com files 2025+ Primes (renamed by Toyota) as "RAV4 Plug-In Hybrid" (checked 2026-12-09).
  { make: "toyota", slug: "toyota-rav4_plug_in_hybrid", yearMin: 2021 },
];

/** Carvana colour facets worth fetching; "Gray" is kept for Heavy Metal / Predawn Gray Toyotas. */
const CARVANA_COLORS = ["Blue", "Silver", "Green", "Red", "Brown", "Gray", "Orange", "Purple"];

interface CarvanaSearch {
  id: string;
  filters: Record<string, unknown>;
  /**
   * Colours (as listings name them, lower case) taken out of `filters` after the search had listed
   * cars in them. Those cars end as untracked rather than sold (searchCovers). Explicit, because
   * a colour facet's results don't all carry that colour: "Green" returns black and red Siennas.
   */
  dropped?: string[];
}
const CARVANA_SEARCHES: CarvanaSearch[] = [
  {
    id: "cv-toyota",
    filters: {
      makes: [{ name: "Toyota", parentModels: [{ name: "Highlander" }, { name: "Grand Highlander" }] }],
      driveTypes: ["Awd", "4wd"],
      colors: CARVANA_COLORS,
      mpg: { min: 26 }, // hybrids only (gas Highlanders are ~24)
      year: { min: 2020 },
      price: { max: CAP_ALL_IN },
    },
  },
  {
    // Every colour: a Sienna that isn't blue or green can be repainted.
    id: "cv-sienna",
    filters: {
      makes: [{ name: "Toyota", parentModels: [{ name: "Sienna" }] }],
      driveTypes: ["Awd", "4wd"],
      year: { min: 2021 },
      price: { max: CAP_ALL_IN },
    },
  },
  {
    // Green Siennas in any trim, drivetrain or price, for the nationwide green tracker.
    id: "cv-sienna-green",
    filters: {
      makes: [{ name: "Toyota", parentModels: [{ name: "Sienna" }] }],
      colors: ["Green"],
      year: { min: 2021 },
    },
  },
  {
    id: "cv-hyundai",
    filters: {
      makes: [{ name: "Hyundai", parentModels: [{ name: "Santa Fe" }] }],
      driveTypes: ["Awd", "4wd"],
      colors: CARVANA_COLORS,
      mpg: { min: 26 },
      year: { min: 2025 },
      price: { max: CAP_ALL_IN },
    },
  },
  {
    // For comparison only (COMPARE_ONLY). Hybrids get 38–41 mpg combined, the gas RAV4 about 30.
    id: "cv-rav4",
    filters: {
      makes: [{ name: "Toyota", parentModels: [{ name: "RAV4" }] }],
      driveTypes: ["Awd", "4wd"],
      // No "Gray": the Heavy Metal / Predawn exception is for Highlanders, and gray RAV4s filled
      // 8 result pages, past the page cap (2026-12-09).
      colors: CARVANA_COLORS.filter((c) => c !== "Gray"),
      mpg: { min: 36 },
      year: { min: 2021 },
      price: { max: CAP_ALL_IN },
    },
    dropped: ["gray"],
  },
  {
    id: "cv-ascent",
    filters: {
      makes: [{ name: "Subaru", parentModels: [{ name: "Ascent" }] }],
      colors: CARVANA_COLORS,
      year: { min: 2025 },
      price: { max: CAP_ALL_IN },
    },
  },
];

/**
 * Whether a search still takes in a listing; inventory.ts ends a car none of its searches covers
 * as untracked rather than sold. Only a Carvana search's `dropped` colours are excluded: dropping
 * "Gray" from cv-rav4 (2026-12-10) otherwise turned 79 listed gray RAV4s into sales.
 */
export function searchCovers(key: string, l: Pick<Listing, "colorGeneric">): boolean {
  const dropped = CARVANA_SEARCHES.find((s) => s.id === key)?.dropped ?? [];
  return !dropped.includes(l.colorGeneric.toLowerCase());
}

// ---------------------------------------------------------------- types

type Family = "sienna" | "highlander" | "grandhighlander" | "santafe" | "ascent" | "rav4";
/**
 * Models tracked for comparison only: searched, recorded and shown on the page, never matched,
 * ranked or announced. The RAV4 seats five in two rows, so it fails the 3-row rule (2026-12-09).
 */
export const COMPARE_ONLY: ReadonlySet<Family> = new Set<Family>(["rav4"]);
/** The verdict reason of a comparison-only car that passed every other rule. */
export const COMPARE_REASON = "2 rows (for comparison)";

/** One vehicle as seen in one search result, normalised across both sites. */
export interface Listing {
  vin: string;
  source: "cars.com" | "Carvana" | "CarMax" | "Autotrader" | "CarGurus" | "TrueCar" | "eBay" | "AutoTempest" | "Driveway" | "Edmunds";
  /**
   * The site's market-price verdict: rating as the site words it ("Great Deal", "great price",
   * "High Price") and dollars below the site's market average (negative = above), when stated.
   */
  deal?: { rating: string; belowMarket: number | null; site: string } | null;
  /** Other sources that listed the same VIN this run (the richest sighting is kept; see SOURCE_RANK). */
  alsoOn?: string[];
  searchId: string;
  year: number;
  make: string;
  model: string;
  /** Resolved trim (VIN decode, listing, seller notes or vPIC; see trim.ts). */
  trim: string;
  /** Trim exactly as the site listed it. Absent in state written before VIN decoding. */
  trimListed?: string;
  trimSource?: string;
  trimNote?: string;
  fuel: string;
  drivetrain: string | null;
  colorGeneric: string;
  paint: string | null;
  miles: number;
  /** Price as listed (cars.com: all-in when the dealer discloses fees; Carvana: before shipping). */
  price: number;
  allIn: number;
  priceNote: string;
  seller: string;
  distanceMi: number | null;
  /** "City, ST" when the dealer ships this car (cars.com STANDARD_SHIPPABLE card); null/absent otherwise. */
  shipFrom?: string | null;
  /** Shipping fee the listing states (null when shippable but unstated; the estimate is used). */
  shipPrice?: number | null;
  origin: Origin | null;
  inRadius: boolean;
  url: string;
  img: string | null;
  seatImg: string | null;
  seatingCapacity: number | null;
  pending: boolean;
  /** Certified pre-owned as the listing states it; null/absent when the source doesn't say. */
  cpo?: boolean | null;
  /** Vehicle-history facts from the listing itself, merged with cars.com's history filters by VIN. */
  history?: VehicleHistory | null;
  /** When the seller listed the car, when the source says (CarMax). */
  listedAt?: string | null;
  interior?: string | null;
  sellerLoc?: { city?: string; state?: string; zip?: string } | null;
  /** Source-specific extras kept for the sales history (MSRP, CarMax features and highlights, …). */
  specs?: Record<string, unknown>;
}

/** History-report facts; null = not stated by any source. */
export interface VehicleHistory {
  noAccidents: boolean | null;
  oneOwner: boolean | null;
  cleanTitle: boolean | null;
  /** false = rental, fleet or other non-personal use. */
  personalUse: boolean | null;
  /** CarMax's prior-use names ("Rental", "Fleet"). */
  priorUse?: string[];
}

/** Result of applying the buyer's criteria to a listing. */
export interface Verdict { ok: boolean; reason: string; family: Family | null; seating: string; colorNote: string; trimNote: string }

interface StateEntry {
  firstSeen: string;
  lastSeen: string;
  firstAllIn: number;
  lastAllIn: number;
  searchId: string;
  listing: Listing;
  seating: string;
  colorNote: string;
  /** Absent in state written before the Sienna trim rule. */
  trimNote?: string;
}

// ---------------------------------------------------------------- fetching

/** Load a page in headless Chromium and return the rendered DOM; throws on a bot wall. */
async function fetchDom(url: string, attempts = 2): Promise<string> {
  mkdirSync(CHROME_PROFILE, { recursive: true });
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const proc = Bun.spawn(
      [
        CHROME, "--headless=new", "--no-sandbox", "--disable-gpu",
        `--user-data-dir=${CHROME_PROFILE}`,
        "--disable-blink-features=AutomationControlled",
        "--blink-settings=imagesEnabled=false", // listing data is in the HTML; skip photo downloads
        `--user-agent=${USER_AGENT}`,
        "--virtual-time-budget=20000",
        "--dump-dom", url,
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    const timer = setTimeout(() => proc.kill(), 240_000);
    const html = await new Response(proc.stdout).text();
    clearTimeout(timer);
    await proc.exited;
    const title = /<title>([^<]*)/.exec(html)?.[1] ?? "";
    if (html.length > 50_000 && !/Just a moment|Attention Required/i.test(title)) return html;
    log(`fetch attempt ${attempt} blocked/short (${html.length} B, title "${title}") ${url}`);
    if (attempt < attempts) await Bun.sleep(15_000);
  }
  throw new Error(`blocked: ${url}`);
}

/** Load a page in the local Kitesurf engine (started on demand) and return its rendered HTML. */
async function fetchKitesurf(url: string): Promise<string> {
  await Bun.spawn(["bun", KITESURF_CLI, "start"], { stdout: "ignore", stderr: "ignore" }).exited;
  const browser = await puppeteer.connect({ browserWSEndpoint: KITESURF_WS });
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const page = await browser.newPage();
      try {
        const res = await page.goto(url, { waitUntil: "load", timeout: 90_000 });
        const html: string = await page.evaluate(() => document.documentElement.outerHTML);
        if (res?.status() === 200 && html.length > 50_000) return html;
        log(`kitesurf attempt ${attempt}: HTTP ${res?.status()} ${html.length} B ${url}`);
      } catch (e) {
        log(`kitesurf attempt ${attempt} failed: ${(e as Error).message} ${url}`);
      } finally {
        await page.close().catch(() => {});
      }
      await Bun.sleep(60_000);
    }
  } finally {
    browser.disconnect();
  }
  throw new Error(`blocked: ${url}`);
}

const unescapeHtml = (s: string): string =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// ---------------------------------------------------------------- cars.com

export function carsUrl(s: CarsSearch, zip: string, page: number, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams(s.national
    ? { zip, maximum_distance: "all", year_min: String(s.yearMin), stock_type: s.national.stock ?? "used", sort: "list_price", page: String(page), ...extra }
    : {
      zip, maximum_distance: String(RADIUS_MI), list_price_max: String(CAP_ALL_IN),
      year_min: String(s.yearMin), stock_type: "all", include_shippable: "true", sort: "list_price", page: String(page), ...extra,
    });
  q.append("makes[]", s.make);
  q.append("models[]", s.slug);
  if (s.national?.color) q.append("exterior_color_slugs[]", s.national.color);
  return `https://www.cars.com/shopping/results/?${q}`;
}

/**
 * Parse every result card. Cards after the "You've seen all" marker are outside the radius; a
 * nationwide search proves nothing about distance, so its cards rely on their stated miles.
 * New-car carousel ads (isaContext CAROUSEL_*) aren't results and are skipped.
 */
export function parseCars(html: string, origin: Origin, searchId: string, national = false): Listing[] {
  const cut = html.indexOf("You've seen all");
  const cards = [...html.matchAll(/data-vehicle-details="([^"]*)"/g)];
  return cards.flatMap((m, i): Listing[] => {
    const v = JSON.parse(unescapeHtml(m[1]));
    if (String(v.isaContext ?? "").startsWith("CAROUSEL")) return [];
    const end = i + 1 < cards.length ? cards[i + 1].index! : m.index! + 30_000;
    const seg = html.slice(m.index!, end);
    const dist = /\((\d+) mi\.?\)/.exec(seg);
    // Exact paint name only appears in the photo caption: alt="Autumn Green Metallic 2026 Subaru ..."
    const alt = /alt="([^"]*?) (?:19|20)\d\d [A-Z]/.exec(seg)?.[1] ?? null;
    const paint = alt && !/^(New|Used|Certified)$/i.test(alt) ? unescapeHtml(alt) : null;
    const disclosed = v.priceStack === "fees_disclosed";
    const price = Number(v.price);
    // Shippable cards come from dealers outside the radius who deliver; their fee is added to all-in.
    const shippable = v.isaContext === "STANDARD_SHIPPABLE" || v.deliveryType === "shippable" || v.shipPrice != null;
    const shipPrice = v.shipPrice != null && v.shipPrice !== "" ? Number(v.shipPrice) : null;
    const shipCost = shippable ? shipPrice ?? SHIP_ESTIMATE_USD : 0;
    const dealGap = /\$([\d,]+) (below|above) the average market price/.exec(seg);
    const dealRating = /data-badge-value="((?:Great|Good|Fair) Deal|High Price|Overpriced)"/.exec(seg)?.[1];
    return [{
      vin: v.vin, source: "cars.com", searchId,
      year: Number(v.year), make: v.make, model: v.model, trim: v.trim ?? "",
      fuel: v.fuelType ?? "", drivetrain: v.drivetrain ?? null,
      colorGeneric: (v.exteriorColor ?? "").toLowerCase(), paint,
      miles: Number(v.mileage ?? 0), price,
      allIn: (disclosed ? price : price + MI_FEE_ESTIMATE) + shipCost,
      priceNote: (disclosed ? "all-in as posted" : `+$${MI_FEE_ESTIMATE} est. fees (undisclosed)`)
        + (shippable ? `; +$${shipCost.toLocaleString("en-US")} shipping${shipPrice == null ? " (est.)" : ""}` : ""),
      shipFrom: shippable ? `${v.seller?.city ?? "?"}, ${v.seller?.state ?? "?"}` : null,
      shipPrice,
      deal: dealRating || dealGap ? {
        rating: dealRating ?? "", site: "cars.com",
        belowMarket: dealGap ? Number(dealGap[1].replace(/,/g, "")) * (dealGap[2] === "below" ? 1 : -1) : null,
      } : null,
      seller: v.seller?.dealerName ?? "Private seller",
      sellerLoc: v.seller ? { city: v.seller.city, state: v.seller.state, zip: v.seller.zip } : null,
      distanceMi: dist ? Number(dist[1]) : null, origin,
      inRadius: !national && (cut < 0 || m.index! < cut),
      cpo: Boolean(v.cpoIndicator),
      specs: { stockType: v.stockType, ...(Number(v.msrp) ? { msrp: Number(v.msrp) } : {}) },
      url: `https://www.cars.com/vehicledetail/${v.listingId}/`,
      img: v.primaryThumbnail ?? null, seatImg: null, seatingCapacity: null, pending: false,
    } satisfies Listing];
  });
}

// ---------------------------------------------------------------- Carvana

const carvanaUrl = (s: CarvanaSearch, page: number): string =>
  `https://www.carvana.com/cars/filters?cvnaid=${Buffer.from(JSON.stringify({ filters: s.filters })).toString("base64")}&page=${page}`;

/** Return the balanced {...} JSON object starting at `start`, honouring strings and escapes. */
function sliceObject(text: string, start: number): string | null {
  let depth = 0, inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** Tiles are JSON blobs embedded (escaped) in the page; shipping is quoted to the IP's location. */
export function parseCarvana(html: string, searchId: string): { listings: Listing[]; deliverTo: string; totalPages: number } {
  const h = html.replace(/\\"/g, '"');
  const loc = /"userDeliveryInfo":\{"city":"([^"]+)","state":"([^"]+)","zip5":"(\d+)"/.exec(h);
  const pages = /"totalMatchedPages":(\d+)/.exec(h);
  const seen = new Set<string>();
  const listings: Listing[] = [];
  for (const m of h.matchAll(/\{"stockNumber":\d+,"vehicleId":/g)) {
    const raw = sliceObject(h, m.index!);
    if (!raw) continue;
    let t: any;
    try { t = JSON.parse(raw); } catch { continue; }
    if (!t.vin || seen.has(t.vin)) continue;
    seen.add(t.vin);
    const price = Number(t.price?.incentivizedPrice ?? t.price?.total ?? 0);
    const ship = Number(t.price?.transportCost ?? 0);
    const fees = Number(t.price?.feesMinusShipping ?? 0);
    listings.push({
      vin: t.vin, source: "Carvana", searchId,
      year: Number(t.year), make: t.make, model: t.parentModel ?? t.model, trim: t.trim ?? "",
      fuel: t.fuelType ?? "", drivetrain: t.driveTrain ?? null,
      colorGeneric: String(t.color ?? "").toLowerCase(), paint: null,
      miles: Number(t.mileage ?? 0), price, allIn: price + ship + fees,
      priceNote: `$${price.toLocaleString()} + $${ship} shipping${fees ? ` + $${fees} fees` : ""} to ${loc ? `${loc[1]} ${loc[3]}` : "?"}`,
      seller: "Carvana", distanceMi: null, origin: null, inRadius: true,
      url: `https://www.carvana.com/vehicle/${t.vehicleId}`,
      img: t.imageUrl ? (String(t.imageUrl).startsWith("http") ? t.imageUrl : `https://cdnblob.fastly.carvana.io${t.imageUrl}`) : (t.standardizedHero ?? null),
      seatImg: t.backSeatImageUrl ?? null,
      seatingCapacity: t.seatingCapacity ?? null,
      pending: Boolean(t.isPurchasePending),
    });
  }
  return { listings, deliverTo: loc ? `${loc[1]}, ${loc[2]} ${loc[3]}` : "unknown", totalPages: pages ? Number(pages[1]) : 1 };
}

// ---------------------------------------------------------------- criteria

export function familyOf(l: Listing): Family | null {
  const m = `${l.model} ${l.trim}`.toLowerCase();
  const hybrid = /hybrid|hev/i.test(`${l.model} ${l.fuel}`);
  if (/sienna/.test(m)) return "sienna";
  // cars.com sometimes files Grand Highlanders as "Highlander Hybrid"; the VIN (5TDA?AB) settles it.
  if (/^5TDA.AB/.test(l.vin)) return hybrid ? "grandhighlander" : null;
  if (/grand highlander/.test(m)) return hybrid ? "grandhighlander" : null;
  if (/highlander/.test(m)) return hybrid ? "highlander" : null;
  if (/santa fe/.test(m)) return hybrid ? "santafe" : null;
  if (/ascent/.test(m)) return "ascent";
  // RAV4 Hybrid and RAV4 Prime / Plug-in Hybrid; the gas RAV4 isn't tracked.
  if (/rav ?4/.test(m)) return hybrid || /prime|plug/i.test(`${l.model} ${l.fuel}`) ? "rav4" : null;
  return null;
}

/** Years with an IIHS TSP/TSP+ or NHTSA 5-star overall (see README.md). */
// RAV4 2021: IIHS TSP (Prime, specific headlights) and TSP 2022–24; later years unchecked (comparison only).
const YEAR_MIN: Record<Family, number> = { sienna: 2021, highlander: 2020, grandhighlander: 2025, santafe: 2025, ascent: 2025, rav4: 2021 };

/**
 * Paint rule: blue/silver/"cool" colours plus Heavy Metal and Predawn Gray; no white/black/beige/other greys.
 * Siennas take any colour (the buyer will repaint one that isn't blue or green); those are noted "repaint".
 */
function colorVerdict(l: Listing, fam: Family): { ok: boolean; note: string } {
  const c = `${l.paint ?? ""} ${l.colorGeneric}`.toLowerCase();
  // Unknown colour (CarGurus via AutoTempest doesn't give one) is ranked as if it needs a repaint.
  if (fam === "sienna") return { ok: true, note: BLUE_GREEN.test(c) ? "" : c.trim() ? "repaint" : "colour not stated (repaint assumed)" };
  if (/heavy metal|predawn/.test(c)) return { ok: true, note: "" };
  // Named white/black paints lose even when a "pearl"/"metallic" suffix or blank generic colour hides them.
  if (/white|wind chill|blizzard|ice cap|serenity|snow|black|midnight/.test(c)) return { ok: false, note: `colour ${l.paint ?? l.colorGeneric}` };
  if (/silver/.test(c)) return { ok: true, note: "" };
  if (/blue|green|red|ruby|crimson|brown|mahogany|bronze|cypress|sapphire|cosmic|atlantis|orange|purple/.test(c)) return { ok: true, note: "" };
  // Carvana only says "Gray": a Toyota grey may be Heavy Metal or Predawn Gray, so keep it flagged.
  if (l.source === "Carvana" && /gr[ae]y/.test(c) && (fam === "highlander" || fam === "grandhighlander"))
    return { ok: true, note: "grey shade unknown (check for Heavy Metal / Predawn Gray)" };
  if (/white|black|beige|vanilla|cement|gr[ae]y|gold|tan\b|ice\b/.test(c)) return { ok: false, note: `colour ${l.paint ?? l.colorGeneric}` };
  return { ok: true, note: "colour not stated" };
}

function seatingVerdict(l: Listing, fam: Family): { ok: boolean; seating: string } {
  const t = l.trim;
  if (fam === "sienna") return { ok: true, seating: "7 or 8 (middle seat removable)" };
  if (/8[- ]?pass/i.test(t) || l.seatingCapacity === 8) return { ok: false, seating: "8-seat bench" };
  if (fam === "santafe") return /calligraphy/i.test(t) ? { ok: true, seating: "captain's std (spec)" } : { ok: false, seating: "bench trim" };
  if (fam === "grandhighlander" && /^le\b/i.test(t)) return { ok: false, seating: "LE = bench" };
  if (/7[- ]?pass/i.test(t) || l.seatingCapacity === 7) return { ok: true, seating: l.seatingCapacity === 7 ? "7 (Carvana)" : "7P (trim)" };
  // vPIC's seat count, only when the maker's VIN pattern pins it to one number.
  const vinSeats = vpicOf(l.vin)?.seats;
  if (vinSeats === "8") return { ok: false, seating: "8-seat bench (VIN)" };
  if (vinSeats === "7") return { ok: true, seating: "7 (VIN)" };
  if (fam === "ascent" && /touring|bronze/i.test(t)) return { ok: true, seating: "7 (Touring)" };
  return { ok: true, seating: "check seating" };
}

/**
 * Sienna grade rule: XLE, Woodland, XSE or Limited, judged on the resolved trim (VIN first).
 * A trim nothing could resolve passes flagged; Discord leaves those out of the ranking.
 */
function siennaTrimVerdict(l: Listing): { ok: boolean; note: string } {
  if (!l.trim.trim()) return { ok: true, note: l.trimNote || "trim unknown" };
  if (SIENNA_TRIMS.test(l.trim)) return { ok: true, note: l.trimNote ?? "" };
  return { ok: false, note: "Sienna trim" };
}

export function drivetrainOk(l: Listing, fam: Family): boolean {
  if (fam === "ascent") return true;
  if (l.drivetrain && /front/i.test(l.drivetrain)) return false;
  if (l.drivetrain && /all|four|awd|4wd/i.test(l.drivetrain)) return true;
  // Sienna VIN position 5 (Toyota filing): S = AXLH45 AWD, R = AXLH40 FWD.
  if (fam === "sienna") return siennaAwdFromVin(l.vin) === true;
  return l.source === "Carvana"; // Carvana searches already filter AWD
}

export function judge(l: Listing): Verdict {
  const fam = familyOf(l);
  const no = (reason: string): Verdict => ({ ok: false, reason, family: fam, seating: "", colorNote: "", trimNote: "" });
  if (!fam) return no("model");
  if (fam === "santafe" && l.vin.startsWith("KM8R")) return no("Palisade VIN");
  if (l.year < YEAR_MIN[fam]) return no("year/safety");
  if (!drivetrainOk(l, fam)) return no("not AWD");
  if (l.source !== "Carvana" && !l.shipFrom && (l.distanceMi != null ? l.distanceMi > RADIUS_MI : !l.inRadius)) return no("distance");
  if (l.allIn > CAP_ALL_IN) return no("price");
  // "Call for price" cards list $0; they'd top every price ranking.
  if (l.price < NO_PRICE_BELOW_USD) return no("no price");
  if (fam === "sienna" && l.miles > SIENNA_MAX_MILES) return no("over 100k mi (hybrid warranty)");
  const col = colorVerdict(l, fam);
  if (!col.ok) return no(col.note);
  const trim = fam === "sienna" ? siennaTrimVerdict(l) : { ok: true, note: l.trimNote ?? "" };
  if (!trim.ok) return no(trim.note);
  // Passed every other rule; still not a match, only a comparison row.
  if (COMPARE_ONLY.has(fam)) return { ok: false, reason: COMPARE_REASON, family: fam, seating: "5 (2 rows)", colorNote: col.note, trimNote: trim.note };
  const seat = seatingVerdict(l, fam);
  if (!seat.ok) return no(seat.seating);
  return { ok: true, reason: "", family: fam, seating: seat.seating, colorNote: col.note, trimNote: trim.note };
}

// ---------------------------------------------------------------- state, output, notify

const logLines: string[] = [];
function log(msg: string): void {
  const line = `${new Date().toISOString()} ${msg}`;
  const err = /^ERROR (\S+): (.*)/.exec(msg);
  if (err) errorText.set(err[1], err[2]);
  logLines.push(line);
  console.log(line);
}

/** The view of an inventory item that the markdown and Discord renderers use. */
function entryOf(it: InvItem): StateEntry {
  return {
    firstSeen: it.firstMatched ?? it.firstSeen, lastSeen: it.lastSeen,
    firstAllIn: it.prices[0]?.allIn ?? it.listing.allIn, lastAllIn: lastPrice(it),
    searchId: `${it.listing.searchId}${it.listing.origin ? "@" + it.listing.origin : ""}`,
    listing: it.listing, seating: it.verdict.seating, colorNote: it.verdict.colorNote, trimNote: it.verdict.trimNote,
  };
}

/** Current matches: listed (not gone), passing the criteria, not a pending Carvana sale. */
const currentMatches = (inv: Inventory): InvItem[] =>
  Object.values(inv.items).filter((it) => isListed(it) && it.verdict.ok && !it.listing.pending);

const usd = (n: number): string => `$${Math.round(n).toLocaleString("en-US")}`;
const esc = (s: string): string => s.replace(/\|/g, "\\|");

/** The market verdict in a few words: "Great Deal, $2,946 below market", or "" when no site gave one. */
function dealText(l: Listing): string {
  const d = l.deal;
  if (!d) return "";
  const gap = d.belowMarket == null ? "" : d.belowMarket >= 0 ? `$${d.belowMarket.toLocaleString("en-US")} below market` : `$${(-d.belowMarket).toLocaleString("en-US")} above market`;
  return [d.rating && d.rating[0].toUpperCase() + d.rating.slice(1), gap].filter(Boolean).join(", ");
}

/** Where the car is: "Carvana delivery", "Dealer, 23 mi from GRR" or "ships from Chicago, IL". */
function whereText(l: Listing, short = false): string {
  if (l.source === "Carvana") return short ? "Carvana" : "Carvana delivery";
  if (l.shipFrom) return short ? `ships from ${l.shipFrom}` : `${l.seller}, ships from ${l.shipFrom}`;
  return short ? `${l.distanceMi ?? "?"} mi ${l.origin}` : `${l.seller}, ${l.distanceMi ?? "?"} mi from ${l.origin}`;
}

function row(e: StateEntry, inDoc: Set<string>, tag: string): string {
  const l = e.listing;
  const photo = l.img ? `<img src="${l.img}" width="160">` : "";
  const seat = l.seatImg ? `[${esc(e.seating)}](${l.seatImg})` : esc(e.seating);
  const where = esc(whereText(l));
  const change = e.lastAllIn !== e.firstAllIn ? ` (was ${usd(e.firstAllIn)})` : "";
  const colour = `${esc(l.paint ?? l.colorGeneric)}${e.colorNote ? ` *(${esc(e.colorNote)})*` : ""}`;
  const trimFlag = e.trimNote ? ` *(${esc(e.trimNote)})*` : l.trimSource && l.trimSource !== "listing" ? ` *(trim from ${esc(l.trimSource)})*` : "";
  return `| ${photo} | ${tag}${inDoc.has(l.vin) ? " 📄" : ""} | [${l.year} ${esc(l.make)} ${esc(l.model)} ${esc(l.trim)}](${l.url})${trimFlag} | ${colour} | ${l.miles.toLocaleString("en-US")} | **${usd(l.allIn)}**${change}<br><sub>${esc(l.priceNote)}</sub> | ${where} | ${seat} | \`${l.vin}\` | ${e.firstSeen.slice(0, 10)} |`;
}

function render(matches: StateEntry[], newVins: Set<string>, drops: Map<string, number>, gone: StateEntry[], pending: Listing[], errors: string[], deliverTo: string): string {
  const inDoc = new Set((CURATED_DOC && existsSync(CURATED_DOC) ? readFileSync(CURATED_DOC, "utf8") : "").match(/\b[0-9A-HJ-NPR-Z]{17}\b/g) ?? []);
  const all = [...matches].sort((a, b) => a.lastAllIn - b.lastAllIn);
  const entries = all.filter((e) => !isNewCar(e.listing));
  const newCars = all.filter((e) => isNewCar(e.listing));
  const head = "| Photo | | Vehicle | Paint | Miles | All-in | Seller (distance) | Seating | VIN | First seen |\n|---|---|---|---|--:|--:|---|---|---|---|";
  const tag = (v: string): string => (newVins.has(v) ? "🆕" : drops.has(v) ? "⬇️" : "");
  const out: string[] = [
    "# Replacement listings watch",
    "",
    `Updated ${new Date().toLocaleString("en-US", { timeZone: "America/Detroit" })} (Detroit time) by \`watch/watch-listings.ts\`. Regenerated every hour, so don't edit by hand.`,
    "",
    "**Criteria applied:**",
    `- 3-row AWD, under $55k all-in, within ${RADIUS_MI} mi of 49506 or 48242, a cars.com dealer that ships (fee added), or Carvana delivery.`,
    "- Models and years: Sienna 2021+ (XLE, Woodland, XSE or Limited), Highlander Hybrid 2020+, Grand Highlander Hybrid 2025+, Santa Fe Hybrid Calligraphy 2025+, Ascent 2025+.",
    "- Colours: blue, silver, green, red or brown, plus Heavy Metal and Predawn Gray. No white, black, beige or other greys. Siennas in any colour; ones that aren't blue or green are marked *repaint*.",
    "- Seating: 8-seat Siennas count because the middle seat comes out; other 8-seat benches are excluded.",
    "",
    `**Key:** 🆕 = matched the criteria for the first time this run; ⬇️ = price dropped; 📄 = already on the private shortlist. Carvana shipping is quoted to ${deliverTo} (Carvana works out the location from this phone's IP). Seating links open Carvana's back-seat photo. A listing missing from ${GONE_AFTER_MISSES} successful searches in a row counts as gone. The filterable inventory, including rejected and gone listings, is \`car-watch/inventory.html\` in Download.`,
    "",
  ];
  if (errors.length) out.push(`> ⚠️ Searches that failed this run (their listings are kept from earlier runs): ${errors.join(", ")}`, "");
  const fresh = entries.filter((e) => newVins.has(e.listing.vin) || drops.has(e.listing.vin));
  if (fresh.length) out.push(`## New or cheaper since last run (${fresh.length})`, "", head, ...fresh.map((e) => row(e, inDoc, tag(e.listing.vin))), "");
  out.push(`## All current matches (${entries.length})`, "", head, ...entries.map((e) => row(e, inDoc, tag(e.listing.vin))), "");
  if (newCars.length) out.push(`## New cars meeting the criteria (${newCars.length}), for comparison; not ranked or announced`, "", head, ...newCars.map((e) => row(e, inDoc, "")), "");
  if (gone.length) out.push(`## Gone this run (${gone.length})`, "", ...gone.map((e) => `- ${e.listing.year} ${e.listing.model} ${e.listing.trim}, ${e.listing.paint ?? e.listing.colorGeneric}, ${usd(e.lastAllIn)}, ${e.listing.seller}: \`${e.listing.vin}\``), "");
  if (pending.length) out.push(`## Carvana purchase pending (${pending.length})`, "", ...pending.map((l) => `- [${l.year} ${l.model} ${l.trim}](${l.url}), ${l.colorGeneric}, ${l.miles.toLocaleString("en-US")} mi, ${usd(l.allIn)}: \`${l.vin}\``), "");
  return out.join("\n");
}

/** How long a phone notification may take before it is abandoned. */
const NOTIFY_TIMEOUT_MS = 25_000;

/** A Termux notification; `urgent` raises it as a heads-up with vibration. */
export interface TermuxNote { id: string; title: string; content: string; action?: string; urgent?: boolean }

/**
 * Post a phone notification. termux-notification can hang for good when the Termux:API app is
 * frozen, and `timeout` can't stop it here: crond (started from a shell that blocks signals) passes
 * its blocked SIGALRM/SIGTERM on, so a 25 s `timeout` hung a run for 65 min (2026-12-14). The
 * client runs in its own process group (setsid) and the whole group gets SIGKILL, which can't be blocked.
 * Returns false when Termux:API didn't answer in time.
 */
export async function termuxNotify(n: TermuxNote): Promise<boolean> {
  const p = Bun.spawn(
    ["setsid", "termux-notification", "--id", n.id, "--title", n.title, "--content", n.content,
      ...(n.action ? ["--action", n.action] : []),
      ...(n.urgent ? ["--priority", "max", "--vibrate", "500,300,500,300,500"] : [])],
    { stdout: "ignore", stderr: "ignore" },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    p.exited.then(() => false),
    new Promise<boolean>((done) => { timer = setTimeout(() => done(true), NOTIFY_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (timedOut) { try { process.kill(-p.pid, "SIGKILL"); } catch { p.kill("SIGKILL"); } }
  return !timedOut;
}

/** The watcher's own notification, which opens the markdown copy on the phone. */
async function notify(title: string, content: string): Promise<void> {
  if (!(await termuxNotify({ id: "highlander-watch", title, content, action: `termux-open ${PHONE_COPY}` }))) {
    log(`notification: no answer from Termux:API in ${NOTIFY_TIMEOUT_MS / 1000} s; abandoned`);
  }
}

// ---------------------------------------------------------------- Discord

/**
 * Toyota Certified (see TOYOTA_CPO): a CPO car at a Toyota dealer, or one Edmunds or Driveway files
 * as certified. Edmunds' CPO is the maker's programme; Driveway's is assumed to be (unverified).
 */
export const toyotaCpo = (l: Listing): boolean =>
  l.cpo === true && (l.source === "Edmunds" || l.source === "Driveway" || /toyota/i.test(l.seller));

/** Years since the assumed in-service date (IN_SERVICE_MONTH of the model year); never negative. */
const serviceYears = (year: number, now: number): number => Math.max(0, (now - Date.UTC(year, IN_SERVICE_MONTH, 1)) / (365.25 * 86_400_000));

/**
 * An unsold new car: the listing says "New" (cars.com), or it states neither and has under
 * NEW_CAR_MILES from a source that also lists new cars. A titled used car with 10 miles (cars.com
 * "Used", CarMax) is used: its warranty started at its first sale. New cars are tracked and
 * recorded but kept out of the ranking and the Discord posts (the buyer's call, 2026-12-09).
 */
export function isNewCar(l: Listing): boolean {
  const stock = l.specs?.stockType;
  if (stock === "New") return true;
  if (stock === "Used" || USED_ONLY_SOURCES.has(l.source)) return false;
  return l.miles < NEW_CAR_MILES;
}

/** One warranty's state: the share used up (0–1) and what that costs in the value score. */
export interface WarrantyUse { name: string; used: number; penalty: number; by: "miles" | "age" }

/**
 * How much of each Toyota warranty a car has used: the larger of its miles and its age as a share
 * of the warranty's limits, so coverage runs down smoothly instead of dropping at a gate. A Toyota
 * Certified car gets the longer of its factory basic coverage and 12 months/12k miles from today
 * (counted against the basic warranty's value), and powertrain to 7 years/100k.
 */
export function warrantyUse(l: Listing, now = Date.now()): WarrantyUse[] {
  // An unsold new car's warranties start when it's bought, whatever its model year.
  const age = isNewCar(l) ? 0 : serviceYears(l.year, now);
  const cpo = toyotaCpo(l);
  return WARRANTY_GATES.map((g) => {
    const share = (miles: number, years: number): { used: number; by: "miles" | "age" } => {
      const m = l.miles / miles, a = age / years;
      return { used: Math.min(1, Math.max(m, a)), by: m >= a ? "miles" : "age" };
    };
    let u = share(g.miles, g.years);
    if (cpo && g.name === "basic") {
      // 12 mo/12k from purchase = a third of a new car's 36 mo/36k, if that beats what's left.
      const fresh = 1 - Math.min(TOYOTA_CPO.comprehensive.miles / g.miles, TOYOTA_CPO.comprehensive.years / g.years);
      if (fresh < u.used) u = { used: fresh, by: u.by };
    }
    if (cpo && g.name === "powertrain") {
      // Remaining CPO powertrain, worth at most a new car's full 5 yr/60k.
      const milesLeft = TOYOTA_CPO.powertrain.miles - l.miles, yearsLeft = TOYOTA_CPO.powertrain.years - age;
      const left = Math.max(0, Math.min(1, milesLeft / g.miles, yearsLeft / g.years));
      u = { used: 1 - left, by: milesLeft / g.miles <= yearsLeft / g.years ? "miles" : "age" };
    }
    return { name: g.name, used: u.used, penalty: Math.round(g.penalty * u.used), by: u.by };
  });
}

/** History additions to the value score, with a word for each (see HISTORY_PENALTY). */
export function historyPenalty(l: Listing): { usd: number; notes: string[] } {
  const h = l.history;
  const parts: [number, string][] = [];
  if (h?.cleanTitle === false) parts.push([HISTORY_PENALTY.titleNotClean, "title not confirmed clean"]);
  if (h?.noAccidents === false) parts.push([HISTORY_PENALTY.accident, "accident (or no report)"]);
  else if (h?.noAccidents == null) parts.push([HISTORY_PENALTY.accidentUnknown, "accident history unknown"]);
  if (h?.oneOwner === false) parts.push([HISTORY_PENALTY.notOneOwner, "2+ owners"]);
  if (h?.personalUse === false) parts.push([HISTORY_PENALTY.notPersonalUse, h.priorUse?.length ? h.priorUse.join("/").toLowerCase() : "not personal use"]);
  return { usd: parts.reduce((n, [d]) => n + d, 0), notes: parts.map(([, w]) => w) };
}

/** Short history facts for display: "Toyota CPO · no accidents · 1 owner". */
export function historyText(l: Listing): string {
  const h = l.history;
  return [
    toyotaCpo(l) ? "Toyota CPO" : l.cpo ? "dealer certified" : "",
    h?.noAccidents ? "no accidents" : h?.noAccidents === false ? "accident or no report" : "",
    h?.oneOwner ? "1 owner" : h?.oneOwner === false ? "2+ owners" : "",
    h?.cleanTitle === false ? "title not confirmed clean" : "",
    h?.personalUse === false ? (h.priorUse?.length ? h.priorUse.join("/").toLowerCase() : "not personal use") : "",
  ].filter(Boolean).join(" · ");
}

/**
 * The value score's additions in words:
 * "+$3,180 tax, +$5,250 miles, +$3,900 warranty used (basic 100%, powertrain 58%), +$2,700 age, +$8,000 not blue/green".
 */
function valueNote(e: StateEntry): string {
  const v = siennaValue(e);
  return [`+${usd(v.tax)} tax`, `+${usd(v.mileCost)} miles`,
    v.warranty ? `+${usd(v.warranty)} warranty used (${v.lapsed.join(", ")})` : "full warranty",
    v.ageCost ? `+${usd(v.ageCost)} age` : "",
    v.toyotaCare ? `−${usd(v.toyotaCare)} ToyotaCare` : "",
    v.trimCredit ? `−${usd(v.trimCredit)} ${v.grade} over XLE` : "",
    v.history ? `+${usd(v.history)} history (${v.historyNotes.join(", ")})` : "",
    v.repaint ? `+${usd(v.repaint)} not blue/green` : ""].filter(Boolean).join(", ");
}

/** The value score's parts; see VALUE_PER_MILE. */
export interface SiennaValue {
  effective: number; tax: number; mileCost: number; warranty: number; lapsed: string[]; ageCost: number;
  /** Credit for ToyotaCare maintenance on a new car (subtracted). */
  toyotaCare: number;
  /** The grade's market premium over an XLE (TRIM_CREDIT; subtracted), and the grade it is for. */
  trimCredit: number; grade: string | null;
  history: number; historyNotes: string[]; repaint: number;
}

/** A model year's resale discount against the newest year in RESALE_BY_MODEL_YEAR. */
export function resaleDiscount(year: number): number {
  const known = RESALE_BY_MODEL_YEAR[year];
  if (known != null) return known;
  const years = Object.keys(RESALE_BY_MODEL_YEAR).map(Number);
  const oldest = Math.min(...years);
  return year > Math.max(...years) ? 0 : RESALE_BY_MODEL_YEAR[oldest] + (oldest - year) * RESALE_PER_OLDER_YEAR;
}

/** The TRIM_CREDIT grade named in a Sienna trim ("Woodland Edition" → Woodland); null for none or unknown. */
export function trimCreditGrade(trim: string): string | null {
  const m = /\b(xle|xse|woodland|limited)\b/i.exec(trim);
  return m ? Object.keys(TRIM_CREDIT).find((g) => g.toLowerCase() === m[1].toLowerCase()) ?? null : null;
}

/** Effective cost used to rank Siennas (lower is better), with its parts. */
export function siennaValue(e: Pick<StateEntry, "listing">, now = Date.now()): SiennaValue {
  const l = e.listing;
  const tax = Math.round(l.allIn * MI_SALES_TAX);
  const mileCost = Math.round(l.miles * VALUE_PER_MILE);
  const use = warrantyUse(l, now);
  const warranty = use.reduce((n, w) => n + w.penalty, 0);
  const ageCost = resaleDiscount(l.year);
  const toyotaCare = isNewCar(l) ? TOYOTACARE_USD : 0;
  const grade = trimCreditGrade(l.trim);
  const trimCredit = grade ? TRIM_CREDIT[grade] : 0;
  const hist = historyPenalty(l);
  const repaint = BLUE_GREEN.test(`${l.paint ?? ""} ${l.colorGeneric}`) ? 0 : REPAINT_USD;
  return {
    effective: l.allIn + tax + mileCost + warranty + ageCost + hist.usd + repaint - toyotaCare - trimCredit,
    tax, mileCost, warranty, ageCost, toyotaCare, trimCredit, grade,
    history: hist.usd, historyNotes: hist.notes, repaint,
    lapsed: use.filter((w) => w.used >= 0.005).map((w) => `${w.name} ${Math.round(w.used * 100)}%${w.used < 1 && w.by === "age" ? " by age" : ""}`),
  };
}

/** Sum of the embed text fields Discord counts toward its 6000-character message limit. */
const embedChars = (em: DiscordEmbed): number =>
  (em.title?.length ?? 0) + (em.description?.length ?? 0) + (em.footer?.text.length ?? 0)
  + (em.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);

interface DiscordEmbed {
  title?: string; url?: string; description?: string; color?: number; timestamp?: string;
  fields?: { name: string; value: string; inline?: boolean }[];
  image?: { url: string }; footer?: { text: string };
}

/** One embed per Sienna, within Discord's per-field limits (title 256, field value 1024). */
function siennaEmbed(e: StateEntry, rank: number, tag: string): DiscordEmbed {
  const l = e.listing;
  const v = siennaValue(e);
  const paint = l.paint ?? (l.colorGeneric || "not stated");
  const blueGreen = v.repaint === 0;
  const where = whereText(l);
  const was = e.lastAllIn !== e.firstAllIn ? ` (was ${usd(e.firstAllIn)})` : "";
  const em: DiscordEmbed = {
    title: `${tag ? tag + " " : ""}#${rank} · ${l.year} Toyota Sienna ${l.trim} AWD`.slice(0, 256),
    url: l.url,
    description: `**${usd(l.allIn)} all-in**${was} · ${l.miles.toLocaleString("en-US")} mi · ${paint}${blueGreen ? "" : " (repaint)"}`,
    color: /green|cypress/i.test(`${paint} ${l.colorGeneric}`) ? 0x2e8b57 : blueGreen ? 0x2f6fd6 : 0x8a8f98,
    fields: [
      { name: "Year", value: String(l.year), inline: true },
      { name: "Trim", value: `${l.trim || "unknown"}\n*from ${l.trimSource ?? "listing"}${e.trimNote ? `; ${e.trimNote}` : ""}*`.slice(0, 1024), inline: true },
      { name: "Mileage", value: `${l.miles.toLocaleString("en-US")} mi`, inline: true },
      { name: "Colour", value: `${paint}${blueGreen ? "" : `\n+${usd(REPAINT_USD)} est. repaint`}`.slice(0, 1024), inline: true },
      { name: "All-in price", value: `${usd(l.allIn)}\n${l.priceNote}`.slice(0, 1024), inline: true },
      { name: "Value score", value: `${usd(v.effective)}\n${valueNote(e)}`.slice(0, 1024), inline: true },
      ...(historyText(l) ? [{ name: "History", value: historyText(l).slice(0, 1024), inline: true }] : []),
      { name: "Seller", value: where.slice(0, 1024), inline: true },
      { name: "Seating", value: e.seating, inline: true },
      ...(equipmentLine(l) ? [{ name: "Equipment", value: equipmentLine(l).slice(0, 1024), inline: false }] : []),
      { name: "VIN", value: `\`${l.vin}\``, inline: true },
      ...(dealText(l) ? [{ name: "Market", value: `${dealText(l)} (${l.deal!.site})`, inline: true }] : []),
    ],
    footer: { text: `${l.source}${l.alsoOn?.length ? ` (also on ${l.alsoOn.join(", ")})` : ""} · first seen ${e.firstSeen.slice(0, 10)}` },
  };
  if (l.img) em.image = { url: l.img };
  return em;
}

/** Siennas in ranking order: used current matches with a known wanted grade, best value first. */
function rankedSiennas(inv: Inventory): InvItem[] {
  return currentMatches(inv)
    .filter((it) => familyOf(it.listing) === "sienna" && it.listing.trim.trim() && !isNewCar(it.listing))
    .sort((a, b) => siennaValue(entryOf(a)).effective - siennaValue(entryOf(b)).effective);
}

/** One line of the ranked list: "3. ▲2 [2022 XLE](url) **$34,589** · 99,600 mi · Predawn Gray · value $54,529". */
function rankLine(it: InvItem, rank: number, marker: string): string {
  const l = it.listing;
  const paint = l.paint ?? (l.colorGeneric || "colour not stated");
  return `${rank}. ${marker ? marker + " " : ""}[${l.year} ${l.trim}](${l.url}) **${usd(l.allIn)}** · ${l.miles.toLocaleString("en-US")} mi · ${paint}`
    + ` · ${whereText(l, true)}${dealText(l) ? ` · **${dealText(l)}**` : ""} · value ${usd(siennaValue(entryOf(it)).effective)}`;
}

/** A 2021+ Sienna with green paint (the nationwide green tracker). */
export const isGreenSienna = (l: Listing): boolean =>
  familyOf(l) === "sienna" && l.year >= YEAR_MIN.sienna && GREEN.test(`${l.paint ?? ""} ${l.colorGeneric}`);

/** Days between listing (the source's date, else first sighting) and the last sighting. */
const daysListed = (it: InvItem): number =>
  Math.max(0, Math.round((Date.parse(it.lastSeen) - Date.parse(it.listing.listedAt ?? it.firstSeen)) / 86_400_000));

/** One green-tracker line: "[2024 XLE AWD](url) $47,499 · 30,177 mi · Cypress · VA · cars.com". */
function greenLine(it: InvItem): string {
  const l = it.listing;
  const awd = drivetrainOk(l, "sienna") ? "AWD" : "FWD";
  const state = l.sellerLoc?.state ?? (l.source === "Carvana" ? "Carvana" : "?");
  return `[${l.year} ${l.trim || "?"} ${awd}](${l.url}) ${usd(lastPrice(it))} · ${l.miles.toLocaleString("en-US")} mi · ${l.paint ?? l.colorGeneric} · ${state} · ${l.source}`;
}

/** What else a post reports besides the ranking: green Siennas listed/sold, source health. */
export interface DiscordExtras {
  greenNew: InvItem[];
  greenSold: InvItem[];
  health: { failing: string[]; recovered: string[] };
}

/**
 * Post to Discord only when the Sienna picture changed: a Sienna matched for the first time, got
 * cheaper, sold, or the top of the ranking moved; a green Sienna was listed or sold anywhere in the
 * US; or a search started failing or recovered. Each post carries the reranked list (▲/▼ against
 * the previous post), a green-tracker embed when there is green news, and a full embed per new or
 * cheaper Sienna. Posts ping only for a new or cheaper match, a new green AWD Sienna, or a search
 * that just started failing; the rest go out with SUPPRESS_NOTIFICATIONS. `force` posts regardless.
 */
async function postDiscord(inv: Inventory, ch: Changes, force: boolean, extras: DiscordExtras): Promise<void> {
  const url = process.env.DISCORD_WEBHOOK_URL ?? (existsSync(DISCORD_URL_PATH) ? readFileSync(DISCORD_URL_PATH, "utf8").trim() : "");
  if (!url) { log("discord: no webhook URL configured, skipped"); return; }
  const ranked = rankedSiennas(inv);
  const vins = ranked.map((it) => it.vin);
  const prev = inv.discord.lastRanking;
  // First run on the inventory: remember the ranking so later posts can show movement.
  if (!prev.length && !force) { inv.discord.lastRanking = vins; log("discord: ranking baseline stored, not posted"); return; }
  const fresh = ranked.filter((it) => ch.newMatches.has(it.vin) || ch.drops.has(it.vin));
  const sold = ch.gone.filter((it) => prev.includes(it.vin));
  const topNow = vins.slice(0, DISCORD_RANK_LINES).join();
  const reordered = topNow !== prev.slice(0, DISCORD_RANK_LINES).join();
  const { greenNew, greenSold, health } = extras;
  const healthNews = health.failing.length + health.recovered.length > 0;
  if (!force && !fresh.length && !sold.length && !reordered && !greenNew.length && !greenSold.length && !healthNews) {
    log("discord: no new, cheaper or sold Siennas, no green news, no health change and the ranking didn't move; not posted");
    return;
  }

  const marker = (it: InvItem, rank: number): string =>
    ch.newMatches.has(it.vin) ? "🆕" : ch.drops.has(it.vin) ? `⬇️ −${usd(ch.drops.get(it.vin)!)}` : rankMove(prev, it.vin, rank);
  const lines = ranked.slice(0, DISCORD_RANK_LINES).map((it, i) => rankLine(it, i + 1, marker(it, i + 1)));
  if (ranked.length > DISCORD_RANK_LINES) lines.push(`…and ${ranked.length - DISCORD_RANK_LINES} more in the inventory page.`);
  if (sold.length) {
    lines.push("", `**Sold or delisted** (missing ${GONE_AFTER_MISSES} searches in a row):`);
    for (const it of sold) lines.push(`- ~~${it.listing.year} ${it.listing.trim} ${usd(lastPrice(it))} · ${it.listing.miles.toLocaleString("en-US")} mi~~ (was #${prev.indexOf(it.vin) + 1})`);
  }
  // Keep whole lines under Discord's 4096-character description limit.
  let description = "";
  for (const line of lines) { if (description.length + line.length + 1 > 4096) break; description += (description ? "\n" : "") + line; }
  const rankingEmbed: DiscordEmbed = {
    title: `Sienna ranking: ${ranked.length} used AWD XLE/Woodland/XSE/Limited under ${usd(CAP_ALL_IN)} all-in`.slice(0, 256),
    description,
    color: 0x2f6fd6,
    footer: { text: `Ranked by all-in + ${MI_SALES_TAX * 100}% tax + $${VALUE_PER_MILE}/mi + used share of each Toyota warranty (${WARRANTY_GATES.map((g) => `${g.name} ${g.years}yr/${g.miles / 1000}k ${usd(g.penalty)}`).join(", ")}; Toyota CPO: 12mo/12k comprehensive, powertrain ${TOYOTA_CPO.powertrain.years}yr/${TOYOTA_CPO.powertrain.miles / 1000}k) + model-year resale discount (${Object.entries(RESALE_BY_MODEL_YEAR).filter(([, v]) => v).map(([y, v]) => `${y} ${usd(v)}`).join(", ")}) + history (accident +${usd(HISTORY_PENALTY.accident)}, unknown +${usd(HISTORY_PENALTY.accidentUnknown)}, 2+ owners +${usd(HISTORY_PENALTY.notOneOwner)}, rental/fleet +${usd(HISTORY_PENALTY.notPersonalUse)}, title not clean +${usd(HISTORY_PENALTY.titleNotClean)}) + ${usd(REPAINT_USD)} if not blue/green − grade premium over XLE (${Object.entries(TRIM_CREDIT).filter(([, v]) => v).map(([g, v]) => `${g} ${usd(v)}`).join(", ")}); over ${SIENNA_MAX_MILES / 1000}k mi excluded · ▲▼ = places moved since the last post`.slice(0, 2048) },
  };
  const carEmbeds = fresh.slice(0, DISCORD_MAX_CAR_EMBEDS)
    .map((it) => siennaEmbed(entryOf(it), vins.indexOf(it.vin) + 1, ch.newMatches.has(it.vin) ? "🆕" : "⬇️"));
  // Carvana photo URLs sometimes 404; Discord would show a broken image, so drop dead ones.
  await Promise.all(carEmbeds.map(async (em) => {
    if (!em.image) return;
    const ok = await fetch(em.image.url, { method: "HEAD" }).then((r) => r.ok, () => false);
    if (!ok) delete em.image;
  }));
  const greenLines = [
    ...greenNew.map((it) => `🟢 **listed** ${greenLine(it)}`),
    ...greenSold.map((it) => `⚪ **sold/delisted** ${greenLine(it)} · ${daysListed(it)} d listed`),
  ];
  let greenText = "";
  for (const line of greenLines) { if (greenText.length + line.length + 1 > 4000) { greenText += "\n…more in analysis.md"; break; } greenText += (greenText ? "\n" : "") + line; }
  const greenEmbed: DiscordEmbed[] = greenLines.length ? [{
    title: `Green Siennas (US, any trim or price): ${greenNew.length} listed, ${greenSold.length} sold or delisted`,
    description: greenText, color: 0x2e8b57,
  }] : [];
  const embeds = [rankingEmbed, ...greenEmbed, ...carEmbeds];
  // Discord rejects the whole message when the embeds' text passes 6000 characters; drop cars from the end.
  const total = (): number => embeds.reduce((n, em) => n + embedChars(em), 0);
  while (embeds.length > 1 + greenEmbed.length && total() > 6000) embeds.pop();
  // Ranking + green alone can still pass 6000: cut whole green lines rather than lose the embed.
  const over = total() - 6000;
  if (over > 0 && greenEmbed.length) {
    greenEmbed[0].description = greenText.slice(0, Math.max(0, greenText.length - over - 40)).replace(/\n[^\n]*$/, "") + "\n…more in analysis.md";
  }

  const newCount = fresh.filter((it) => ch.newMatches.has(it.vin)).length;
  const summary = [
    newCount && `${newCount} new`, fresh.length - newCount && `${fresh.length - newCount} cheaper`, sold.length && `${sold.length} sold`,
    greenNew.length && `${greenNew.length} green listed`, greenSold.length && `${greenSold.length} green sold`,
  ].filter(Boolean).join(", ") || (reordered ? "ranking changed" : healthNews ? "source health" : "current ranking");
  const unknownTrim = currentMatches(inv).filter((it) => familyOf(it.listing) === "sienna" && !it.listing.trim.trim() && !isNewCar(it.listing));
  const failing = unhealthy(inv);
  const content = `**Sienna watch: ${summary}.**`
    + (fresh.length > carEmbeds.length ? ` (${fresh.length - carEmbeds.length} more new/cheaper not shown as cards.)` : "")
    + (unknownTrim.length ? `\nNot ranked (trim unknown): ${unknownTrim.map((it) => `[${it.listing.year} ${usd(it.listing.allIn)}](<${it.listing.url}>)`).join(", ")}.` : "")
    + (failing.length ? `\n⚠️ Failing ${HEALTH_ALERT_AFTER}+ runs in a row (their cars are kept as last seen): ${failing.map(([k, h]) => `${k} since ${h.failingSince?.slice(5, 16).replace("T", " ")} UTC (${(h.lastError ?? "").slice(0, 80)})`).join("; ")}` : "")
    + (health.recovered.length ? `\n✅ Working again: ${health.recovered.join(", ")}` : "");
  const ping = fresh.length > 0 || health.failing.length > 0 || greenNew.some((it) => drivetrainOk(it.listing, "sienna"));
  const body = JSON.stringify({
    username: "Sienna watch", content: content.slice(0, 2000), embeds,
    allowed_mentions: { parse: [] },
    ...(ping ? {} : { flags: 1 << 12 }), // SUPPRESS_NOTIFICATIONS
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${url}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (res.ok) {
        const msg = (await res.json()) as { id?: string };
        inv.discord.lastRanking = vins;
        inv.discord.lastPost = new Date().toISOString();
        log(`discord: posted message ${msg.id ?? "?"}: ${summary}; ${embeds.length - 1} car cards`);
        return;
      }
      const text = await res.text();
      if (res.status === 429 && attempt === 1) {
        const wait = Number(JSON.parse(text).retry_after ?? 5);
        log(`discord: rate limited, retrying in ${wait}s`);
        await Bun.sleep(Math.ceil(wait * 1000) + 250);
        continue;
      }
      log(`discord: HTTP ${res.status} ${text.slice(0, 300)}`);
      return;
    } catch (e) {
      log(`discord: ${(e as Error).message}`);
      if (attempt === 2) return;
      await Bun.sleep(5_000);
    }
  }
}

// ---------------------------------------------------------------- trim resolution

/** Replace each listing's trim with the resolved one, keeping the site's text in trimListed. */
function applyTrims(listings: Listing[]): void {
  for (const l of listings) {
    const listed = l.trimListed ?? l.trim;
    const r = familyOf({ ...l, trim: listed }) === "sienna" ? resolveSiennaTrim(l.vin, listed) : resolveOtherTrim(l.vin, listed);
    Object.assign(l, { trimListed: listed, trim: r.trim, trimSource: r.source, trimNote: r.note });
  }
}

/** cars.com detail pages read per run for interiors at most (Firecrawl credits; each VIN once). */
const INTERIORS_PER_RUN = 10;

/**
 * Read cars.com detail pages for two things, each VIN once (failures retried daily):
 * - the seller's notes of Siennas whose trim is still unknown but that pass every other rule;
 * - the interior colour of used Sienna matches whose listing gives none (INTERIORS_PER_RUN a run).
 * Firecrawl first (when a key is set; it doesn't touch the phone), then the phone's Edge through
 * the CFC bridge. Headless Chromium isn't tried: cars.com detail pages always give it the
 * Cloudflare challenge. Cached interiors are applied to every sighting of the VIN.
 */
async function fillFromDetailPages(listings: Listing[]): Promise<void> {
  const want = new Map<string, { l: Listing; forTrim: boolean }>();
  let interiorSlots = INTERIORS_PER_RUN;
  // Another site's sighting or the JD Power build record may already name the interior.
  const known = new Set(listings.filter((l) => l.interior || buildOf(l.vin)?.interior).map((l) => l.vin));
  for (const l of listings) {
    if (l.source !== "cars.com" || want.has(l.vin)) continue;
    const v = judge(l);
    if (!v.ok || v.family !== "sienna") continue;
    if (l.trimSource === "unknown" && notesDue(l.vin)) want.set(l.vin, { l, forTrim: true });
    else if (!known.has(l.vin) && !isNewCar(l) && interiorDue(l.vin) && interiorSlots > 0) { want.set(l.vin, { l, forTrim: false }); interiorSlots--; }
  }
  for (const { l, forTrim } of want.values()) {
    let html: string | null = null, source = "";
    const fetchers: [string, (u: string) => Promise<string | null>][] = [
      ["cars.com page via Firecrawl", fetchViaFirecrawl],
      ["cars.com page via Edge (CFC bridge)", fetchViaEdge],
    ];
    for (const [name, fetcher] of fetchers) {
      try { html = await fetcher(l.url); } catch (e) { log(`detail page ${l.vin}: ${(e as Error).message}`); }
      if (html) { source = name; break; }
    }
    if (!html) { recordNotes(l.vin, { trim: null, ok: false, source: "blocked (no Firecrawl key, bridge down, or both fetches failed)" }); continue; }
    const trim = siennaTrimFromText(ownListingText(html)), interior = parseCarsInterior(html);
    recordNotes(l.vin, { trim, ok: true, source, interior });
    log(`detail page ${l.vin}: ${forTrim ? `trim ${trim ?? "not named"}, ` : ""}interior ${interior ?? "not stated"}`);
  }
  for (const l of listings) l.interior ??= cachedInterior(l.vin);
  if ([...want.values()].some((w) => w.forTrim)) applyTrims(listings);
}

// ---------------------------------------------------------------- cars.com reading and history flags

type HistoryField = (typeof HISTORY_FILTERS)[keyof typeof HISTORY_FILTERS];
/**
 * cars.com history flags by VIN: a field is set once filter passes judged it; `checked` = last
 * pass; `misses` = consecutive passes that didn't return the car (false needs HISTORY_FALSE_AFTER).
 */
type HistoryFlags = Record<string, Partial<Record<HistoryField, boolean>> & { checked: string; misses?: Partial<Record<HistoryField, number>> }>;
/** Filtered passes in a row that must miss a car before its flag reads false (result sets vary). */
const HISTORY_FALSE_AFTER = 2;

const loadFlags = (): HistoryFlags => (existsSync(HISTORY_FLAGS_PATH) ? JSON.parse(readFileSync(HISTORY_FLAGS_PATH, "utf8")) : {});

/** Read every results page of a cars.com search (up to maxPages); complete = nothing left unread. */
async function readCars(s: CarsSearch, origin: Origin, extra: Record<string, string> = {}, maxPages = s.maxPages ?? CARS_MAX_PAGES): Promise<{ listings: Listing[]; complete: boolean }> {
  const id = `${s.id ?? s.slug}@${origin}`;
  const listings: Listing[] = [];
  let pages = 1, complete = true;
  for (let page = 1; page <= pages; page++) {
    const html = await fetchDom(carsUrl(s, ZIPS[origin], page, extra));
    const cards = parseCars(html, origin, s.id ?? s.slug, Boolean(s.national));
    listings.push(...cards);
    if (page === 1) {
      // total_listings counts the in-radius cards; shippable/nearby extras are appended at the end.
      const total = Number(/"total_listings":(\d+)/.exec(html)?.[1] ?? cards.length);
      const need = Math.ceil(total / CARS_PAGE_SIZE);
      pages = Math.min(need, maxPages);
      if (need > maxPages) { complete = false; log(`${id}${Object.keys(extra).length ? ` ${Object.keys(extra)}` : ""}: ${total} listings, only the cheapest ${maxPages * CARS_PAGE_SIZE} read`); }
    }
  }
  return { listings, complete };
}

/**
 * Run cars.com's history filters on one search and fold the results into `flags` (mutated). Only
 * cars the unfiltered search returned as results (inside the radius, or any car nationwide) are
 * judged; shippable/nearby filler cards may not come back in a filtered search.
 */
async function checkHistory(s: CarsSearch, origin: Origin, base: Listing[], flags: HistoryFlags, now: string): Promise<void> {
  const judged = base.filter((l) => s.national || l.inRadius);
  for (const [param, field] of Object.entries(HISTORY_FILTERS)) {
    const r = await readCars(s, origin, { [param]: "true" });
    if (!r.complete) continue; // a capped pass can't show absence
    const have = new Set(r.listings.map((l) => l.vin));
    for (const l of judged) {
      const f = (flags[l.vin] ??= { checked: now });
      f.checked = now;
      const misses = (f.misses ??= {});
      if (have.has(l.vin)) { f[field] = true; misses[field] = 0; }
      else if (f[field] !== true) {
        misses[field] = (misses[field] ?? 0) + 1;
        if (misses[field]! >= HISTORY_FALSE_AFTER) f[field] = false;
      }
    }
  }
}

/**
 * Field-wise merge of history facts from every sighting and the cars.com flags: true from any
 * source wins over false, except that a stated prior use (CarMax: rental/fleet) means not personal use.
 */
export function mergeHistory(hs: (Partial<VehicleHistory> | null | undefined)[]): VehicleHistory | null {
  const present = hs.filter((h): h is Partial<VehicleHistory> => Boolean(h));
  if (!present.length) return null;
  const pick = (k: "noAccidents" | "oneOwner" | "cleanTitle" | "personalUse"): boolean | null =>
    present.some((h) => h[k] === true) ? true : present.some((h) => h[k] === false) ? false : null;
  const priorUse = [...new Set(present.flatMap((h) => h.priorUse ?? []))];
  return {
    noAccidents: pick("noAccidents"), oneOwner: pick("oneOwner"), cleanTitle: pick("cleanTitle"),
    personalUse: priorUse.length ? false : pick("personalUse"), ...(priorUse.length ? { priorUse } : {}),
  };
}

type ColourCache = Record<string, { colour: string | null; checked: string }>;

/**
 * Matching Siennas listed only through AutoTempest's CarGurus feed have no colour, so they are
 * ranked with the repaint penalty. Read the colour from CarGurus' details page in the phone's
 * Chrome (COLOUR_FILL_PER_RUN at most), cached per VIN; cached colours are applied every run.
 */
async function fillCargurusColours(entries: { l: Listing; v: Verdict }[], phone: () => Promise<PhoneChrome>): Promise<void> {
  const cache: ColourCache = existsSync(COLOUR_CACHE_PATH) ? JSON.parse(readFileSync(COLOUR_CACHE_PATH, "utf8")) : {};
  const blank = entries.filter(({ l, v }) => v.ok && v.family === "sienna" && !l.paint && !l.colorGeneric && cargurusDetailsUrl(l.url));
  let fetched = 0;
  for (const { l } of blank) {
    const hit = cache[l.vin];
    const due = !hit || (hit.colour == null && Date.now() - Date.parse(hit.checked) > 86_400_000);
    if (due && fetched < COLOUR_FILL_PER_RUN) {
      fetched++;
      try {
        cache[l.vin] = { colour: parseCargurusColour(await (await phone()).load(cargurusDetailsUrl(l.url)!)), checked: new Date().toISOString() };
        log(`colour ${l.vin}: ${cache[l.vin].colour ?? "not stated"} (CarGurus)`);
      } catch (e) { log(`colour ${l.vin}: ${(e as Error).message}`); break; } // phone unreachable: try next run
    }
    const colour = cache[l.vin]?.colour;
    if (colour) Object.assign(l, { paint: colour, colorGeneric: colour.toLowerCase() });
  }
  // The colour note was judged before the fill.
  for (const entry of blank) if (entry.l.paint) entry.v = judge(entry.l);
  if (fetched) writeFileSync(COLOUR_CACHE_PATH, JSON.stringify(cache, null, 1));
}

/** National used 2021+ Sienna search on cars.com (all colours) for the market census. */
const MARKET_SEARCH: CarsSearch = { make: "toyota", slug: "toyota-sienna", yearMin: 2021, id: "market-sienna-us", national: {} };
/** Pages per colour in the shade census (white, the largest, needs ~39). */
const SHADE_MAX_PAGES = 50;

/**
 * The national market census (market.ts): cars.com's filter-panel counts for each scope once a
 * day, and every card of every colour once a week for exact paint names. `force` runs both
 * (--market). Results go to the sales history database; failures are logged and retried next run.
 */
async function runMarket(inv: Inventory, now: string, force: boolean): Promise<void> {
  const due = (key: string, every: number): boolean =>
    force || Date.now() - Date.parse(inv.lastRuns?.[key] ?? "1970-01-01") >= every - 10 * 60_000;
  const day = now.slice(0, 10);
  const db = openHistory(HISTORY_DB);
  try {
    if (due("market", MARKET_EVERY_MS)) {
      try {
        for (const scope of MARKET_SCOPES) {
          const rows = parseFacets(await fetchDom(carsUrl(MARKET_SEARCH, ZIPS.GRR, 1, scope.params)));
          if (!rows.some((r) => r.facet === "exterior_color_slugs")) throw new Error(`no colour counts for "${scope.name}" (layout changed?)`);
          saveFacets(db, day, scope.name, rows);
        }
        (inv.lastRuns ??= {}).market = now;
        log(`market: facet counts saved for ${MARKET_SCOPES.length} scopes`);
      } catch (e) { log(`ERROR market-facets: ${(e as Error).message}`); }
    }
    if (due("shades", SHADES_EVERY_MS)) {
      try {
        let cards = 0;
        for (const colour of CARS_COLOURS) {
          const r = await readCars({ ...MARKET_SEARCH, national: { color: colour } }, "GRR", {}, SHADE_MAX_PAGES);
          saveShades(db, day, aggregateShades(colour, r.listings));
          cards += r.listings.length;
        }
        (inv.lastRuns ??= {}).shades = now;
        log(`market: shade census saved (${cards} cards)`);
      } catch (e) { log(`ERROR market-shades: ${(e as Error).message}`); }
    }
  } finally { db.close(); }
}

/**
 * One listing per VIN from all of this run's sightings of it: first a sighting within reach (not
 * rejected for distance), then the richest source (SOURCE_RANK), then, within one source, the
 * closest search centre. Facts missing from the kept sighting (paint, interior, listing date,
 * location, CPO, market verdict) are filled from the others, history is merged with the cars.com
 * flags, and the other sources are noted in alsoOn. Expects trims already resolved.
 */
export function mergeSightings(ls: Listing[], flags: Partial<VehicleHistory> | null = null): Listing {
  const reach = new Map(ls.map((x) => [x, judge(x).reason === "distance" ? 1 : 0]));
  const sorted = [...ls].sort((a, b) => reach.get(a)! - reach.get(b)! || SOURCE_RANK[a.source] - SOURCE_RANK[b.source]
    || (a.distanceMi ?? 999) - (b.distanceMi ?? 999));
  const l = { ...sorted[0] };
  const colourFrom = sorted.find((x) => x.paint || x.colorGeneric);
  if (!l.paint && !l.colorGeneric && colourFrom) Object.assign(l, { paint: colourFrom.paint, colorGeneric: colourFrom.colorGeneric });
  l.interior ??= sorted.find((x) => x.interior)?.interior ?? null;
  l.listedAt ??= sorted.find((x) => x.listedAt)?.listedAt ?? null;
  l.sellerLoc ??= sorted.find((x) => x.sellerLoc)?.sellerLoc ?? null;
  if (l.cpo == null) l.cpo = sorted.find((x) => x.cpo != null)?.cpo ?? null;
  l.history = mergeHistory([...sorted.map((x) => x.history), flags]);
  // Market verdict: the kept sighting's, else the first other site that gives a dollar gap, else any rating.
  if (!l.deal?.belowMarket) l.deal = sorted.find((x) => x.deal?.belowMarket != null)?.deal ?? l.deal ?? sorted.find((x) => x.deal)?.deal ?? null;
  const others = [...new Set(sorted.map((x) => x.source).filter((src) => src !== l.source))];
  if (others.length) l.alsoOn = others;
  return l;
}

/**
 * Fill facts the listing lacks from the VIN's build record: the paint (when the listing names no
 * Toyota paint), interior and seat count, and keep the build's MSRP, packages and options in
 * specs.build. Returns whether the paint changed (the verdict's colour note must be redone).
 */
export function applyBuild(l: Listing, b: Build | null = buildOf(l.vin)): boolean {
  if (!b) return false;
  let paintChanged = false;
  // Only a real Toyota paint: some builds list the charge ("Special Color", "Premium Paint") instead.
  const p = b.paint ? canonicalPaint(`${b.paint.name} ${b.paint.code}`, null) : null;
  if (p && !p.name.endsWith("(not named)") && canonicalPaint(l.paint, l.colorGeneric).name.endsWith("(not named)")) {
    Object.assign(l, { paint: p.name, colorGeneric: l.colorGeneric || p.family });
    paintChanged = true;
  }
  l.interior ??= b.interior?.name ?? null;
  l.seatingCapacity ??= b.seats;
  l.specs = { ...l.specs, build: { msrp: b.msrp, trim: b.trimName, packages: b.packages, options: b.options.filter((o) => !/^STD/.test(o.code)).map((o) => `${o.name} (${o.code})`) } };
  return paintChanged;
}

/** Equipment of a Sienna listing: the year/grade reference plus what its build record adds. */
export function equipmentOf(l: Listing): Equipment & { buildMsrp: number | null; buildPackages: string[]; buildOptions: string[] } {
  const eq = equipmentFor(l.vin, l.year, l.trim, familyOf(l) === "sienna" ? drivetrainOk(l, "sienna") : null);
  const b = (l.specs?.build ?? null) as { msrp?: number | null; packages?: string[]; options?: string[] } | null;
  return { ...eq, buildMsrp: b?.msrp ?? null, buildPackages: b?.packages ?? [], buildOptions: b?.options ?? [] };
}

/** One line for cards: "new $44,995 (Toyota list) · XLE Plus Package · as built $50,725: Woodland Edition, Quick Charge Cable". */
export function equipmentLine(l: Listing): string {
  const q = equipmentOf(l);
  return [
    q.msrpNew ? `new ${usd(q.msrpNew)} (${q.year} ${q.grade ?? l.trim} list)` : "",
    ...q.vinPackages.map((p) => `${p} (VIN)`),
    q.buildMsrp || q.buildPackages.length || q.buildOptions.length
      ? `as built${q.buildMsrp ? ` ${usd(q.buildMsrp)}` : ""}${[...q.buildPackages, ...q.buildOptions].length ? `: ${[...q.buildPackages, ...q.buildOptions].join(", ")}` : ""}` : "",
  ].filter(Boolean).join(" · ");
}

/** Last error message per search key, taken from the "ERROR key: message" log lines. */
const errorText = new Map<string, string>();

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const only = [...args].find((a) => a.startsWith("--only="))?.slice(7);
  const inv = loadInventory(INVENTORY_PATH, LEGACY_STATE_PATH, familyOf);
  // --page-only: rebuild inventory.html from the saved inventory under the current criteria,
  // without searching (the inventory file itself is left as the last run wrote it).
  if (args.has("--page-only")) {
    for (const it of Object.values(inv.items)) it.verdict = judge(it.listing);
    writePage(inv);
    return;
  }
  const now = new Date().toISOString();
  const seen: Listing[] = [];
  const okSearches = new Set<string>();
  const errors: string[] = [];
  let deliverTo = "unknown";
  const flags = loadFlags();

  if (!only || only === "carscom") {
    const historyDue = args.has("--history-flags") || Date.now() - Date.parse(inv.lastRuns?.history ?? "1970-01-01") >= HISTORY_EVERY_MS - 10 * 60_000;
    let historyRan = false;
    for (const s of CARS_SEARCHES) for (const origin of (s.national ? ["GRR"] : Object.keys(ZIPS)) as Origin[]) {
      const id = `${s.id ?? s.slug}@${origin}`;
      let base: { listings: Listing[]; complete: boolean };
      try { base = await readCars(s, origin); } catch (e) { errors.push(id); log(`ERROR ${id}: ${(e as Error).message}`); continue; }
      seen.push(...base.listings);
      if (base.complete) okSearches.add(id);
      if (s.history && historyDue && base.complete) {
        try { await checkHistory(s, origin, base.listings, flags, now); historyRan = true; }
        catch (e) { log(`history flags ${id}: ${(e as Error).message}`); }
      }
    }
    if (historyRan) {
      writeFileSync(HISTORY_FLAGS_PATH, JSON.stringify(flags));
      (inv.lastRuns ??= {}).history = now;
    }
    await runMarket(inv, now, args.has("--market"));
  }
  if (!only || only === "carvana") {
    for (const s of CARVANA_SEARCHES) {
      try {
        let page = 1, total = 1;
        do {
          if (seen.some((l) => l.source === "Carvana")) await Bun.sleep(CARVANA_GAP_MS);
          const r = parseCarvana(await fetchKitesurf(carvanaUrl(s, page)), s.id);
          seen.push(...r.listings);
          total = r.totalPages;
          if (r.deliverTo !== "unknown") deliverTo = r.deliverTo;
        } while (++page <= Math.min(total, 6));
        if (total <= 6) okSearches.add(s.id);
        else log(`${s.id}: ${total} pages, first 6 read`);
      } catch (e) { errors.push(s.id); log(`ERROR ${s.id}: ${(e as Error).message}`); }
    }
  }

  // Other sources (Sienna only): AutoTempest's CarGurus/TrueCar/eBay feed, Autotrader, Driveway,
  // CarMax and Edmunds; the last two share one tab in the LAN phone's Chrome, opened on first use.
  // The LAN phone's Chrome, opened on first use by CarMax, Edmunds or the CarGurus colour fill.
  const phone: { p: Promise<PhoneChrome> | null } = { p: null };
  const openPhone = (): Promise<PhoneChrome> => (phone.p ??= openPhoneChrome(log));
  // One entry per VIN after merging the sightings (filled in below, before the phone is closed).
  const best = new Map<string, { l: Listing; v: Verdict; keys: string[] }>();
  const rejected = new Map<string, number>();
  try {
    if (!only || only === "extra") {
      const env: SourceEnv = {
        fetchDom: (u) => fetchDom(u), log, zips: ZIPS, radiusMi: RADIUS_MI, priceCap: CAP_ALL_IN,
        feeEstimate: MI_FEE_ESTIMATE, userAgent: USER_AGENT, phone: openPhone,
      };
      // Edmunds takes ~11 min, so it runs every few hours; skipped runs leave its listings as they were.
      const edmundsDue = Date.now() - Date.parse(inv.lastRuns?.edmunds ?? "1970-01-01") >= EDMUNDS_EVERY_MS - 10 * 60_000;
      const searches = [searchAutotempest, searchAutotrader, searchDriveway, searchCarmax, ...(edmundsDue || args.has("--edmunds") ? [searchEdmunds] : [])];
      for (const search of searches) {
        const r = await search(env);
        // Only a run that reached Edmunds restarts its clock; a failure (phone off the LAN) retries next hour.
        if (search === searchEdmunds && r.ok.length) (inv.lastRuns ??= {}).edmunds = now;
        seen.push(...r.listings);
        r.ok.forEach((id) => okSearches.add(id));
        errors.push(...r.errors);
      }
    }

    // Resolve trims from the VIN (Toyota filings + vPIC), then the listing's own text where needed.
    await decodeVins(seen.map((l) => l.vin), log);
    applyTrims(seen);
    applyTrims(Object.values(inv.items).map((it) => it.listing));
    await fillFromDetailPages(seen);
    saveCache();

    // One sighting per VIN: the richest source (SOURCE_RANK), then the closest search centre. Facts
    // missing from the kept sighting (paint, interior, listing date, location, CPO) are filled from
    // the others, history is merged with the cars.com flags, and every search that saw it is kept.
    const sightings = new Map<string, Listing[]>();
    for (const l of seen) sightings.set(l.vin, [...(sightings.get(l.vin) ?? []), l]);
    for (const [vin, ls] of sightings) {
      const f = flags[vin];
      const l = mergeSightings(ls, f ? { noAccidents: f.noAccidents, oneOwner: f.oneOwner, cleanTitle: f.cleanTitle, personalUse: f.personalUse } : null);
      const v = judge(l);
      if (!v.ok) rejected.set(v.reason, (rejected.get(v.reason) ?? 0) + 1);
      best.set(vin, { l, v, keys: [...new Set(ls.map(searchKey))] });
    }
    if (!only || only === "extra") await fillCargurusColours([...best.values()], openPhone);
  } finally {
    if (phone.p) await (await phone.p.catch(() => null))?.close();
  }
  // Build records (JD Power, builds.ts) for 2021+ Siennas: matches first, then green ones.
  if (!only || only === "extra") {
    const order = (e: { l: Listing; v: Verdict }): number => (e.v.ok ? 0 : isGreenSienna(e.l) ? 1 : 2);
    const siennas = [...best.values()].filter((e) => familyOf(e.l) === "sienna" && e.l.year >= YEAR_MIN.sienna).sort((a, b) => order(a) - order(b));
    try { await fetchBuilds(siennas.map((e) => e.l.vin), USER_AGENT, log); } catch (e) { log(`builds: ${(e as Error).message}`); }
  }
  for (const entry of best.values()) if (applyBuild(entry.l)) entry.v = judge(entry.l);
  const pending = [...best.values()].filter(({ l, v }) => v.ok && l.pending).map(({ l }) => l);

  // A listing counts as missing only when every search that has listed it ran completely; failed,
  // capped, skipped (--only, Edmunds off-cycle) searches leave it as it was.
  const ch = reconcile(inv, [...best.values()], (key) => okSearches.has(key), judge, now, searchCovers);
  // A search's first successful run only builds its baseline: cars that only it returned aren't announced.
  const firstTime = new Set([...okSearches].filter((k) => !inv.health?.[k]?.lastOk));
  const quiet = (vin: string): boolean => (best.get(vin)?.keys ?? []).every((k) => firstTime.has(k));
  let baseline = 0;
  for (const vin of [...ch.seenNew]) if (quiet(vin)) { inv.items[vin].baseline = true; ch.seenNew.delete(vin); baseline++; }
  for (const vin of [...ch.newMatches]) if (quiet(vin)) ch.newMatches.delete(vin);
  if (baseline) log(`baseline: ${baseline} listings from first-time searches (${[...firstTime].join(", ")}) not announced`);
  const health = updateHealth(inv, okSearches, new Map(errors.map((k) => [k, errorText.get(k) ?? errorText.get(k.split("@")[0]) ?? "failed"])), now);
  for (const k of health.failing) log(`HEALTH ${k}: failed ${HEALTH_ALERT_AFTER} runs in a row`);
  const matches = currentMatches(inv);
  // New cars are recorded (history.db, analysis.md) but not posted.
  const greenNew = [...ch.seenNew].map((v) => inv.items[v]).filter((it) => it && isGreenSienna(it.listing) && !isNewCar(it.listing));
  const greenSold = ch.goneAll.filter((it) => isGreenSienna(it.listing) && !isNewCar(it.listing));

  const md = render(matches.map(entryOf), ch.newMatches, ch.drops, ch.gone.map(entryOf), pending, errors, deliverTo);
  writeFileSync(OUT_PATH, md);
  try { mkdirSync(dirname(PHONE_COPY), { recursive: true }); copyFileSync(OUT_PATH, PHONE_COPY); }
  catch (e) { log(`phone copy failed: ${(e as Error).message}`); }
  if (ch.newMatches.size || ch.drops.size || ch.gone.length) {
    // Detroit-local timestamp, e.g. car-watch/2026-12-03_1500.md, so each change set is a new file.
    const stamp = new Date().toLocaleString("sv-SE", { timeZone: "America/Detroit" }).replace(" ", "_").replace(/:/g, "").slice(0, 15);
    try { mkdirSync(PHONE_SNAPSHOT_DIR, { recursive: true }); writeFileSync(join(PHONE_SNAPSHOT_DIR, `${stamp}.md`), md); }
    catch (e) { log(`snapshot failed: ${(e as Error).message}`); }
  }

  const counts = Object.values(inv.items).reduce((m, it) => m.set(it.status, (m.get(it.status) ?? 0) + 1), new Map<string, number>());
  const bySource = seen.reduce((m, l) => m.set(l.searchId, (m.get(l.searchId) ?? 0) + 1), new Map<string, number>());
  log(`seen ${seen.length} (${best.size} VINs), matches ${matches.length}, new ${ch.newMatches.size}, drops ${ch.drops.size}, gone ${ch.gone.length}, untracked ${ch.untracked}, back ${ch.back.size}, pending ${pending.length}, `
    + `green listed ${greenNew.length} sold ${greenSold.length}, inventory ${JSON.stringify(Object.fromEntries(counts))}, `
    + `by search ${JSON.stringify(Object.fromEntries(bySource))}, errors [${errors.join(",")}]; rejected ${JSON.stringify(Object.fromEntries(rejected))}`);

  // Phone notification for used cars only (new ones are recorded, not announced).
  const usedNew = [...ch.newMatches].filter((v) => !isNewCar(inv.items[v].listing));
  const usedDrops = [...ch.drops].filter(([v]) => !isNewCar(inv.items[v].listing));
  if (!args.has("--no-notify") && (usedNew.length || usedDrops.length)) {
    const lines = usedNew.map((v) => {
      const l = inv.items[v].listing;
      return `🆕 ${l.year} ${l.model} ${l.trim} ${l.paint ?? l.colorGeneric} ${usd(l.allIn)} ${whereText(l, true)}`;
    }).concat(usedDrops.map(([v, d]) => {
      const l = inv.items[v].listing;
      return `⬇️ ${l.year} ${l.model} ${l.trim} −${usd(d)} → ${usd(l.allIn)}`;
    }));
    await notify(`Car watch: ${usedNew.length} new, ${usedDrops.length} cheaper`, lines.slice(0, 8).join("\n"));
  }
  // Partial (--only) runs would post a half-refreshed list, so they skip Discord.
  if (!args.has("--no-discord") && !only) await postDiscord(inv, ch, args.has("--discord-now"), { greenNew, greenSold, health });
  saveInventory(INVENTORY_PATH, inv);
  writePage(inv);

  // Sales history: every VIN's specs, listing episodes and price/mileage changes, then the exports.
  try {
    const run: RunSummary = { at: now, seen: seen.length, vins: best.size, ok: [...okSearches], errors, bySource: Object.fromEntries(bySource) };
    const h = recordHistory(HISTORY_DB, inv, run, {
      family: familyOf, green: isGreenSienna, toyotaCpo, isNew: isNewCar,
      equipment: (l) => {
        if (familyOf(l) !== "sienna") return { msrpNew: null, buildMsrp: null, packages: [], seats: l.seatingCapacity };
        const q = equipmentOf(l);
        return { msrpNew: q.msrpNew, buildMsrp: q.buildMsrp, packages: [...q.vinPackages, ...q.buildPackages], seats: l.seatingCapacity };
      },
      awd: (l) => { const f = familyOf(l); return f ? drivetrainOk(l, f) : null; },
    });
    log(`history: ${h.episodesOpened} episodes opened, ${h.episodesClosed} closed, ${h.episodesReopened} reopened, ${h.observations} price/mileage changes`);
    writeAnalysis(HISTORY_DB, { csv: HISTORY_CSV, md: ANALYSIS_MD });
  } catch (e) { log(`history failed: ${(e as Error).stack ?? (e as Error).message}`); }
}

/** Drivetrain for the page: the listing's own words, else a Sienna's VIN, else Carvana's AWD filter. */
export function driveLabel(l: Listing): string {
  const d = l.drivetrain ?? "";
  if (/all|awd/i.test(d)) return "AWD";
  if (/four|4wd|4x4/i.test(d)) return "4WD";
  if (/front|fwd/i.test(d)) return "FWD";
  if (/rear|rwd/i.test(d)) return "RWD";
  if (familyOf(l) === "sienna") {
    const awd = siennaAwdFromVin(l.vin);
    if (awd !== null) return awd ? "AWD (VIN)" : "FWD (VIN)";
  }
  if (l.source === "Carvana") return "AWD (search filter)";
  return "drive not stated";
}

/** Interior words that describe a colour or material; other text in the field (e.g. "Roof Rails") is dropped. */
const INTERIOR_WORDS = /black|gr[ae]y|graphite|brown|tan\b|beige|chateau|macadamia|moonstone|flannel|red|blue|ivory|noble|leather|cloth|fabric|softex|white|stone|mocha|sand|cream|parchment|ash|slate|java|camel|bronze|green|light|dark/i;
const SEAT_MATERIAL = /leather|softex|cloth|fabric|suede|vinyl/i;

/** A seat material in display form, from any text naming one. */
const materialName = (t: string): string | null =>
  /softex/i.test(t) ? "SofTex leatherette" : /leather/i.test(t) ? "leather" : /fabric|cloth/i.test(t) ? "cloth" : null;

/** Seat materials from plainest to richest. */
const MATERIAL_RANK: Readonly<Record<string, number>> = { cloth: 0, "SofTex leatherette": 1, leather: 2 };

/**
 * The seat material a JD Power build record states ("Seating: SofTex Seat Trim"), when it names
 * exactly one; records that list several (generic "Wagon" styles) say nothing reliable.
 */
export function buildSeatMaterial(b: Pick<Build, "options"> | null): string | null {
  const found = new Set((b?.options ?? []).filter((o) => o.group === "Seating" && /seat (trim|material)/i.test(o.name))
    .map((o) => materialName(o.name)).filter((m): m is string => m !== null));
  return found.size === 1 ? [...found][0] : null;
}

/**
 * Interior for the page: the listing's colour and material. When the listing names no material,
 * the build record's (marked "build record"), else a Sienna grade's standard seats
 * (sienna-reference.json, marked "per grade"). SofTex is Toyota's synthetic leather; it says so,
 * so a search for "leather" finds it too (=leather or -softex leaves it out).
 */
export function interiorLabel(interior: string | null | undefined, standard: string[], buildMaterial: string | null = null): string {
  const text = interior && INTERIOR_WORDS.test(interior) ? interior.trim() : "";
  if (SEAT_MATERIAL.test(text)) return text.replace(/softex/i, "SofTex leatherette");
  const item = standard.find((x) => /softex/i.test(x)) ?? standard.find((x) => /leather/i.test(x) && !/pkg|package/i.test(x))
    ?? standard.find((x) => /fabric|cloth/i.test(x));
  const graded = item ? materialName(item) : null;
  // A build record can show an upgrade (an XSE's Premium Package leather) but not a downgrade:
  // generic records list a base style's cloth even for a Limited, which always has leather.
  if (buildMaterial && (!graded || MATERIAL_RANK[buildMaterial] > MATERIAL_RANK[graded]))
    return [text, `${buildMaterial} (build record)`].filter(Boolean).join(" ");
  return [text, graded ? `${graded} (per grade)` : ""].filter(Boolean).join(" ");
}

/** Serialise the inventory for the page: every tracked VIN, with ranking and value for Siennas. */
function pageRows(inv: Inventory): PageRow[] {
  const ranks = new Map(rankedSiennas(inv).map((it, i) => [it.vin, i + 1]));
  return Object.values(inv.items).map((it) => {
    const l = it.listing, e = entryOf(it), sienna = familyOf(l) === "sienna";
    const standard = sienna ? equipmentOf(l).standard : [];
    return {
      vin: it.vin, status: it.status, pending: l.pending,
      firstSeen: it.firstSeen, firstMatched: it.firstMatched ?? null, lastSeen: it.lastSeen, goneAt: it.goneAt ?? null, untracked: it.untracked ?? false,
      prices: it.prices, ok: it.verdict.ok, reason: it.verdict.reason, family: it.verdict.family ?? familyOf(l), seating: it.verdict.seating,
      notes: [it.verdict.colorNote, it.verdict.trimNote, l.trimSource && l.trimSource !== "listing" ? `trim from ${l.trimSource}` : "",
        l.alsoOn?.length ? `also on ${l.alsoOn.join(", ")}` : "", historyText(l),
        l.listedAt ? `listed since ${l.listedAt.slice(0, 10)}` : ""].filter(Boolean),
      year: l.year, make: l.make, model: l.model, trim: l.trim, paint: l.paint ?? (l.colorGeneric || "colour not stated"),
      miles: l.miles, allIn: l.allIn, priceNote: l.priceNote,
      where: whereText(l),
      source: l.source, url: l.url, img: l.img,
      deal: dealText(l) || null, belowMarket: l.deal?.belowMarket ?? null,
      value: sienna ? siennaValue(e).effective : null, valueNote: sienna ? valueNote(e) : null, rank: ranks.get(it.vin) ?? null,
      newCar: isNewCar(l), compare: isNewCar(l) || it.verdict.reason === COMPARE_REASON,
      drive: driveLabel(l), interior: interiorLabel(l.interior, standard, buildSeatMaterial(buildOf(l.vin))),
      equipment: sienna ? equipmentLine(l) || null : null, standard,
    };
  });
}

const PAGE_CSS = `
:root{color-scheme:dark;--bg:#0f1115;--card:#181b22;--line:#262b36;--fg:#e6e8ee;--dim:#9aa3b2;--acc:#5b9cff;--new:#2fbf71;--drop:#f0a43a;--bad:#e5534b}
*{box-sizing:border-box}html,body{overflow-x:hidden}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{position:sticky;top:0;z-index:2;background:rgba(15,17,21,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);padding:10px 12px}
h1{font-size:17px;margin:0 0 2px}#updated,#count{color:var(--dim);font-size:12.5px}
.controls{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.controls input[type=search],.controls select{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:10px;padding:9px 10px;font-size:15px;min-height:42px}
.controls input[type=search]{flex:1 1 100%;min-width:0}.controls select{flex:1 1 0;min-width:0}.controls label{display:flex;align-items:center;gap:6px;color:var(--dim);min-height:42px}
@media (max-width:560px){.controls label{flex:1 1 100%;min-height:32px}}
.controls input[type=checkbox]{width:20px;height:20px}
#list{display:grid;gap:12px;padding:12px;grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column;min-width:0}.body>*{overflow-wrap:anywhere}
.card.is-gone{opacity:.55}.ph{display:block;aspect-ratio:16/10;background:#0b0d11}
.ph img{width:100%;height:100%;object-fit:cover;display:block}.noimg{display:grid;place-items:center;height:100%;color:var(--dim)}
.body{padding:10px 12px 12px;display:flex;flex-direction:column;gap:4px}
.title{color:var(--fg);font-weight:600;text-decoration:none;font-size:16px}.title:active{color:var(--acc)}
.price b{font-size:18px}.val{color:var(--dim);font-size:13px;margin-left:6px}
.meta,.foot,.notes,.hist{color:var(--dim);font-size:13px}.notes{color:#c7b37a}.foot code{font-size:11.5px}
.hist span{white-space:nowrap}
.badges{display:flex;flex-wrap:wrap;gap:5px;min-height:4px}
.b{font-size:11.5px;font-weight:600;border-radius:999px;padding:2px 8px;border:1px solid var(--line)}
.b.rank{background:#1e2a44;color:#9cc0ff}.b.new{background:#123222;color:var(--new)}.b.drop{background:#3a2a10;color:var(--drop)}
.b.warn{background:#33300f;color:#e3d36b}.b.gone{background:#2a1416;color:var(--bad)}.b.rej{background:#22252d;color:var(--dim)}
.empty{color:var(--dim);padding:20px}
h1 .rep{font-size:12.5px;font-weight:400;color:var(--acc);margin-left:6px;text-decoration:none;white-space:nowrap}
.help{flex:1 1 100%;color:var(--dim);font-size:13px}.help summary{cursor:pointer;min-height:28px}.help code{color:var(--fg)}
#widen{background:none;border:0;padding:0;color:var(--acc);font:inherit;text-decoration:underline;cursor:pointer}
`;

/** Write the self-contained inventory page and copy it to the phone's Download/car-watch folder. */
function writePage(inv: Inventory): void {
  try {
    const data: PageData = { generated: new Date().toISOString(), lastRun: inv.lastRun ?? new Date().toISOString(), rows: pageRows(inv) };
    const script = new Bun.Transpiler({ loader: "ts" }).transformSync(readFileSync(PAGE_SCRIPT, "utf8"));
    // "</" inside inlined JSON or code would end the <script> element early.
    const json = JSON.stringify(data).replace(/<\//g, "<\\/");
    const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>carizard · car inventory</title><style>${PAGE_CSS}</style></head>
<body><header><h1>Car inventory <a class="rep" href="https://carizard.win/analysis.html">sales history &amp; price model →</a></h1><div id="updated"></div>
<div class="controls">
<input id="q" type="search" placeholder='blue awd leather price<50k mi<30k · "black leather"' aria-label="Search" title='Words must all match. "Quotes" keep a phrase together, =word matches whole words only, -word excludes, a comma or "or" gives alternatives. paint:, interior:, trim:, drive:, dealer:, source: limit a word to one field. price<50k, mi<=30000, year>=2023, value<55k, days>30 limit numbers.'>
<details class="help"><summary>Search tips</summary><p>Words must all match: <code>blue awd leather</code>. <code>"black leather"</code> keeps a phrase together; <code>=leather</code> skips leatherette and SofTex; <code>-xse</code> excludes; <code>blue, cypress</code> or <code>blue or cypress</code> gives alternatives. <code>interior:black</code>, <code>paint:</code>, <code>trim:</code>, <code>drive:</code>, <code>dealer:</code>, <code>source:</code> limit a word to one field. <code>price&lt;50k</code>, <code>mi&lt;=30000</code>, <code>year&gt;=2023</code>, <code>value&lt;55k</code>, <code>days&gt;30</code> limit numbers. The address keeps the search, so a link opens the same view.</p></details>
<select id="family" aria-label="Model"></select>
<select id="scope" aria-label="Which listings"><option value="matches">Used matches</option><option value="new">For comparison (new cars, RAV4)</option><option value="all">All tracked</option><option value="rejected">Rejected only</option></select>
<select id="sort" aria-label="Sort"><option value="value">Best value</option><option value="price">Lowest price</option><option value="miles">Lowest miles</option><option value="newest">Newest</option><option value="year">Newest year</option><option value="drop">Biggest drop</option><option value="market">Most below market</option></select>
<label><input id="gone" type="checkbox"> show gone</label>
</div><div id="count"></div></header>
<main id="list"></main>
<script>window.INVENTORY = ${json};</script>
<script type="module">${script.replace(/<\/script/gi, "<\\/script")}</script>
</body></html>`;
    writeFileSync(PAGE_PATH, html);
    mkdirSync(PHONE_SNAPSHOT_DIR, { recursive: true });
    copyFileSync(PAGE_PATH, PHONE_PAGE);
  } catch (e) { log(`inventory page failed: ${(e as Error).message}`); }
}

// Imported by the tests and history/analysis modules for its parsers and rules; runs only as a script.
if (import.meta.main) await main();
