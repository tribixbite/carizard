/**
 * Analysis of the sales history (watch/history.db, see history.ts): writes the full episode table
 * as CSV and a markdown report. Called at the end of every watcher run; run by hand with
 *   env -u BUN_BINARY_PATH bun watch/analyze.ts [db] [--csv=path] [--md=path]
 * which prints the report (and writes the files when paths are given).
 *
 * "Sold" means gone from every search that listed the car for GONE_AFTER_MISSES complete runs in a
 * row; a dealer pulling a car or sending it to auction looks the same. The sale date is the last
 * sighting. Days listed start at the source's listing date when it gives one (CarMax), otherwise
 * at the first sighting; a car already listed when its searches started is "censored" (its days
 * listed are a floor) and is left out of the days-to-sell medians.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalPaint } from "./paints.ts";

/** One episode joined with its vehicle, as exported. */
export interface HistRow {
  /** "untracked": ended because no search covers it any more; neither listed nor sold. */
  id: number; vin: string; status: "listed" | "sold" | "untracked"; year: number; make: string; model: string; family: string | null;
  trim: string; trim_group: string; drivetrain: string | null; awd: number | null; paint: string | null; color_generic: string;
  green: number; paint_name: string | null; paint_family: string | null; msrp_new: number | null; msrp_build: number | null;
  packages: string | null; seats: number | null; is_new: number | null; interior: string | null; cpo: number | null; toyota_cpo: number | null; no_accidents: number | null;
  one_owner: number | null; clean_title: number | null; personal_use: number | null; prior_use: string | null;
  ever_matched: number; reject_reason: string | null; source: string; sources: string; seller: string;
  seller_city: string | null; seller_state: string | null; seller_zip: string | null; distance_mi: number | null;
  ship_from: string | null; ship_price: number | null; url: string; listed_at: string | null; first_seen: string;
  last_seen: string; ended_at: string | null; end_reason: string | null; censored: number; first_price: number; last_price: number;
  first_all_in: number; last_all_in: number; min_all_in: number; max_all_in: number; first_miles: number; last_miles: number;
  deal_rating: string | null; below_market: number | null; days_listed: number; pending: number;
  /** Earliest asking price recorded on the episode's current source (price cuts compare like with like). */
  first_price_same_source: number | null;
}

const DAY = 86_400_000;
/** Listings not seen for this long without being declared gone (a search failing) are left out of "listed now". */
const STALE_DAYS = 2;

/** Sienna grade from the free-text trim (XLE Woodland → Woodland; "8 Passenger" suffixes ignored). */
export function trimGroup(trim: string): string {
  const t = trim.toLowerCase();
  for (const [re, g] of [[/platinum/, "Platinum"], [/limited/, "Limited"], [/woodland/, "Woodland"], [/\bxse\b/, "XSE"], [/\bxle\b/, "XLE"], [/\ble\b/, "LE"]] as const) {
    if (re.test(t)) return g;
  }
  return "other";
}

export function loadRows(db: Database, now = Date.now()): HistRow[] {
  const raw = db.query(`SELECT e.*, v.year, v.make, v.model, v.family, v.trim, v.drivetrain, v.awd, v.paint, v.color_generic,
      v.green, v.paint_name, v.paint_family, v.msrp_new, v.msrp_build, v.packages, v.seats, v.is_new, v.interior, v.cpo, v.toyota_cpo, v.no_accidents, v.one_owner, v.clean_title, v.personal_use, v.prior_use,
      v.matched AS ever_matched, v.reject_reason,
      (SELECT o.price FROM observations o WHERE o.episode_id = e.id AND o.source = e.source AND o.price IS NOT NULL
        ORDER BY o.at LIMIT 1) AS first_price_same_source
    FROM episodes e JOIN vehicles v USING (vin) ORDER BY e.id`).all() as Omit<HistRow, "status" | "trim_group" | "days_listed">[];
  return raw.map((r) => {
    const end = r.ended_at ? Date.parse(r.ended_at) : Math.min(now, Date.parse(r.last_seen) + STALE_DAYS * DAY);
    return {
      ...r, status: !r.ended_at ? "listed" : r.end_reason === "untracked" ? "untracked" : "sold", trim_group: trimGroup(r.trim ?? ""),
      days_listed: Math.max(0, Math.round((end - Date.parse(r.listed_at ?? r.first_seen)) / DAY)),
    };
  });
}

// ---------------------------------------------------------------- statistics

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface OlsResult { names: string[]; coef: number[]; se: number[]; n: number; r2: number; fitted: (x: number[]) => number }

/**
 * Ordinary least squares with heteroscedasticity-robust (HC3) standard errors: asking-price
 * spread grows with price, so classical errors understate the uncertainty. Columns that are
 * constant in the data (a dummy no row has) are dropped first. Returns null when there are fewer
 * rows than columns + 5 or the design is singular.
 */
export function ols(names: string[], X: number[][], y: number[]): OlsResult | null {
  const keep = names.map((_, j) => j === 0 || new Set(X.map((r) => r[j])).size > 1);
  const cols = names.flatMap((nm, j) => (keep[j] ? [j] : []));
  const Z = X.map((r) => cols.map((j) => r[j]));
  const k = cols.length, n = Z.length;
  if (n < k + 5) return null;
  // Normal equations: (Z'Z) b = Z'y, solved with Gauss-Jordan on [Z'Z | I | Z'y]; the middle
  // block ends as (Z'Z)^-1.
  const A = Array.from({ length: k }, (_, i) => [
    ...Array.from({ length: k }, (_, j) => Z.reduce((s, r) => s + r[i] * r[j], 0)),
    ...Array.from({ length: k }, (_, j) => (i === j ? 1 : 0)),
    Z.reduce((s, r, t) => s + r[i] * y[t], 0),
  ]);
  for (let c = 0; c < k; c++) {
    let p = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-9) return null;
    [A[c], A[p]] = [A[p], A[c]];
    const d = A[c][c];
    for (let j = 0; j < A[c].length; j++) A[c][j] /= d;
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c];
      if (f) for (let j = 0; j < A[r].length; j++) A[r][j] -= f * A[c][j];
    }
  }
  const coef = A.map((row) => row[2 * k]);
  const inv = A.map((row) => row.slice(k, 2 * k));
  const fit = (z: number[]): number => z.reduce((s, v, j) => s + v * coef[j], 0);
  const resid = Z.map((r, t) => y[t] - fit(r));
  const ybar = y.reduce((s, v) => s + v, 0) / n;
  const sst = y.reduce((s, v) => s + (v - ybar) ** 2, 0);
  const sse = resid.reduce((s, e) => s + e * e, 0);
  // HC3: (Z'Z)^-1 [sum z z' e^2 / (1-h)^2] (Z'Z)^-1, h = z'(Z'Z)^-1 z (the row's leverage).
  const meat = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  Z.forEach((z, t) => {
    const iz = inv.map((row) => row.reduce((s, v, j) => s + v * z[j], 0));
    const h = z.reduce((s, v, j) => s + v * iz[j], 0);
    const w = resid[t] ** 2 / Math.max(1e-9, (1 - h) ** 2);
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) meat[i][j] += w * z[i] * z[j];
  });
  const se = inv.map((row, i) => {
    // (inv · meat · inv)[i][i] = row_i · meat · row_i (inv is symmetric).
    let v = 0;
    for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) v += row[a] * meat[a][b] * row[b];
    return Math.sqrt(Math.max(0, v));
  });
  return { names: cols.map((j) => names[j]), coef, se, n, r2: sst ? 1 - sse / sst : 0, fitted: (x: number[]) => fit(cols.map((j) => x[j])) };
}

// ---------------------------------------------------------------- price model

const MODEL_TRIMS = ["LE", "XSE", "Woodland", "Limited", "Platinum"] as const; // XLE is the base
/** Seller groups with their own pricing (CarMax and Carvana are no-haggle); cars.com dealers are the base. */
const MODEL_SELLERS: [name: string, sources: string[]][] = [
  ["CarMax", ["CarMax"]], ["Carvana", ["Carvana"]], ["Driveway", ["Driveway"]], ["Edmunds", ["Edmunds"]],
  ["Autotrader", ["Autotrader"]], ["CarGurus feed", ["CarGurus", "TrueCar", "eBay", "AutoTempest"]],
];

/** The price the model explains: price with dealer fees (stated or estimated), shipping removed. */
export const modelPrice = (r: HistRow): number => r.last_all_in - (r.ship_price ?? 0);

/** Design for the Sienna asking-price model: model-year levels come from the sample (oldest = base). */
function designFor(years: number[]): { names: string[]; row: (r: HistRow) => number[] } {
  const levels = years.slice(1);
  return {
    names: ["intercept", "per 10k miles", ...levels.map(String), ...MODEL_TRIMS, "AWD", "green", "blue", "Toyota CPO",
      ...MODEL_SELLERS.map(([nm]) => `sold by ${nm}`)],
    row: (r) => [
      1, r.last_miles / 10_000,
      ...levels.map((y) => (r.year === y ? 1 : 0)),
      ...MODEL_TRIMS.map((t) => (r.trim_group === t ? 1 : 0)),
      r.awd ? 1 : 0, r.paint_family === "green" || r.green ? 1 : 0, r.paint_family === "blue" ? 1 : 0, r.toyota_cpo ? 1 : 0,
      ...MODEL_SELLERS.map(([, src]) => (src.includes(r.source) ? 1 : 0)),
    ],
  };
}

/** Grades the buyer wants (the criteria's XLE, Woodland, XSE, Limited). */
const WANTED_GRADES = new Set(["XLE", "Woodland", "XSE", "Limited"]);

/**
 * Asking price (modelPrice) of 2021+ used Siennas, one row per VIN (its latest episode; listed or
 * sold), not new, 500–150k mi, known grade and drivetrain, on mileage, model year, grade, AWD, paint family
 * (green, blue), Toyota CPO and the seller group. Coefficients are dollars against the oldest
 * model year's FWD XLE at a cars.com dealer. `awdOnly` fits AWD cars alone (the buyer's market).
 */
export function priceModel(rows: HistRow[], awdOnly = false): { model: OlsResult; sample: HistRow[]; row: (r: HistRow) => number[]; base: number } | null {
  const latest = new Map<string, HistRow>();
  for (const r of rows) if (!latest.has(r.vin) || r.id > latest.get(r.vin)!.id) latest.set(r.vin, r);
  const sample = [...latest.values()].filter((r) => r.family === "sienna" && r.year >= 2021 && !r.is_new && r.last_miles >= 500 && r.last_miles <= 150_000
    && r.trim_group !== "other" && r.awd != null && (!awdOnly || r.awd === 1) && r.last_price > 5_000);
  const years = [...new Set(sample.map((r) => r.year))].sort();
  if (!years.length) return null;
  const d = designFor(years);
  const model = ols(d.names, sample.map(d.row), sample.map(modelPrice));
  return model ? { model, sample, row: d.row, base: years[0] } : null;
}

// ---------------------------------------------------------------- report

const usd = (n: number | null | undefined): string => (n == null ? "–" : `${n < 0 ? "−" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`);
const mi = (n: number): string => n.toLocaleString("en-US");
const md = (s: string | null | undefined): string => String(s ?? "").replace(/\|/g, "\\|");
const day = (iso: string | null): string => (iso ? iso.slice(0, 10) : "–");
const drive = (r: HistRow): string => (r.awd == null ? "?" : r.awd ? "AWD" : "FWD");
/** Asking-price cut over the episode on its current source (a change of source isn't a cut). */
const cutOf = (r: HistRow): number => Math.max(0, (r.first_price_same_source ?? r.last_price) - r.last_price);
const cutText = (r: HistRow): string => (cutOf(r) > 0 ? usd(cutOf(r)) : "");
/** Sort key that puts "call for price" ($0) listings last. */
const priced = (r: HistRow): number => (r.last_price >= 1_000 ? r.last_price : Infinity);
const daysText = (r: HistRow): string => `${r.censored ? "≥" : ""}${r.days_listed}`;

function table(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)];
}

/** Days-to-sell median line over uncensored sold episodes. */
function sellSpeed(sold: HistRow[]): string {
  const firm = sold.filter((r) => !r.censored);
  const m = median(firm.map((r) => r.days_listed));
  return m == null ? `no uncensored sales yet (${sold.length} sold, all already listed when tracking began)`
    : `median ${m} days from listing to sale (${firm.length} sales with a known start; ${sold.length - firm.length} more were already listed when tracking began)`;
}

export function report(rows: HistRow[], meta: { since: string | null; runs: number; vins: number }, now = Date.now()): string {
  const out: string[] = [
    "# Car-watch sales history", "",
    `Generated ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC from watch/history.db: ${meta.runs} runs since ${day(meta.since)}, ${meta.vins} VINs, ${rows.length} listing episodes.`,
    "",
    `"Sold" = gone from every search that listed it for 3 complete runs in a row (a dealer pulling the car looks the same); the sale date is the last sighting. Days listed with ≥ were already listed when tracking began. Prices are asking prices.`,
    "",
  ];
  const sienna = rows.filter((r) => r.family === "sienna" && r.year >= 2021);
  const live = (r: HistRow): boolean => r.status === "listed" && now - Date.parse(r.last_seen) < STALE_DAYS * DAY;

  // Green tracker
  const green = sienna.filter((r) => r.green);
  const gSold = green.filter((r) => r.status === "sold").sort((a, b) => b.ended_at!.localeCompare(a.ended_at!));
  const gLive = green.filter(live);
  out.push("## Green Siennas, 2021+, anywhere in the US", "",
    `- Listed now: **${gLive.length}** (${gLive.filter((r) => r.awd).length} AWD). Sold or delisted: **${gSold.length}** (${gSold.filter((r) => r.awd).length} AWD).`,
    `- Speed: ${sellSpeed(gSold)}; AWD: ${sellSpeed(gSold.filter((r) => r.awd))}.`,
    `- Median asking price now, AWD by model year: ${[...new Set(gLive.filter((r) => r.awd).map((r) => r.year))].sort().map((y) => `${y} ${usd(median(gLive.filter((r) => r.awd && r.year === y && r.last_price >= 1_000).map((r) => r.last_price)))}`).join(", ") || "–"}.`,
    "");
  if (gSold.length) {
    out.push(`### Sold or delisted (${gSold.length})`, "", ...table(
      ["Last seen", "Car", "Miles", "Last price", "Cut", "Days", "Where", "Source"],
      gSold.slice(0, 60).map((r) => [day(r.ended_at), `[${r.year} ${md(r.trim)} ${drive(r)}](${r.url})`, mi(r.last_miles), usd(r.last_price),
        cutText(r), daysText(r), md(r.seller_state ?? r.ship_from ?? ""), r.source]),
    ), "");
  }
  out.push(`### Listed now (${gLive.length}), cheapest first`, "", ...table(
    ["Car", "Paint", "Miles", "Price", "Days", "Where", "History", "Source"],
    gLive.sort((a, b) => priced(a) - priced(b)).map((r) => [`[${r.year} ${md(r.trim)} ${drive(r)}](${r.url})`, md(r.paint ?? r.color_generic),
      mi(r.last_miles), r.last_price >= 1_000 ? usd(r.last_price) : "not priced", daysText(r), md(r.seller_state ?? r.ship_from ?? ""), historyCell(r), r.source]),
  ), "");

  // Criteria matches (used; new cars have their own section)
  const matched = sienna.filter((r) => r.ever_matched && !r.is_new);
  const mSold = matched.filter((r) => r.status === "sold").sort((a, b) => b.ended_at!.localeCompare(a.ended_at!));
  const cut = mSold.filter((r) => cutOf(r) > 0);
  out.push("## Used Siennas that met the criteria (AWD, wanted grade, under $55k all-in, ≤100k mi, in reach)", "",
    `- Listed now: **${matched.filter(live).length}**. Sold or delisted: **${mSold.length}**; ${sellSpeed(mSold)}.`,
    `- ${cut.length} of ${mSold.length} sold after a price cut; median cut ${usd(median(cut.map(cutOf)))}.`,
    "");
  if (mSold.length) {
    out.push(`### Most recent sales`, "", ...table(
      ["Last seen", "Car", "Paint", "Miles", "Last price", "Cut", "Days", "Seller", "Source"],
      mSold.slice(0, 30).map((r) => [day(r.ended_at), `[${r.year} ${md(r.trim)}](${r.url})`, md(r.paint ?? r.color_generic), mi(r.last_miles),
        usd(r.last_price), cutText(r), daysText(r), md(r.seller), r.source]),
    ), "");
  }

  // Price model
  const pm = priceModel(rows);
  const awdModel = priceModel(rows, true);
  out.push("## What moves a 2021+ Sienna's asking price", "");
  if (!pm) out.push("Not enough data yet for the price model.", "");
  else {
    const { model, sample } = pm;
    const sold = sample.filter((r) => r.status === "sold").length, listed = sample.filter((r) => r.status === "listed").length;
    const dropped = model.n - sold - listed;
    out.push(`Linear model over ${model.n} Siennas, one per VIN (${listed} listed now, ${sold} sold${dropped ? `, ${dropped} no longer searched` : ""}; R² ${model.r2.toFixed(2)}). Price is the asking price with dealer fees (stated or the $314 Michigan estimate), shipping removed. Each line is the dollar difference against a ${pm.base} FWD XLE at a cars.com dealer, with a 95% range from robust (HC3) errors.`, "",
      ...table(["Term", "Effect", "95% range"], model.names.map((nm, i) => [nm, usd(model.coef[i]), `${usd(model.coef[i] - 1.96 * model.se[i])} to ${usd(model.coef[i] + 1.96 * model.se[i])}`])),
      "");
    // Colour premiums from the AWD-only fit: the buyer's market, and green is sampled nationwide.
    const colourModel = awdModel ?? pm;
    for (const fam of ["green", "blue"] as const) {
      const g = colourModel.model.names.indexOf(fam);
      if (g < 0) continue;
      const c = colourModel.model.coef[g], se = colourModel.model.se[g], lo = c - 1.96 * se, hi = c + 1.96 * se;
      const n = colourModel.sample.filter((r) => (fam === "green" ? r.paint_family === "green" || r.green : r.paint_family === "blue")).length;
      out.push(`**${fam[0].toUpperCase() + fam.slice(1)} paint${awdModel ? ", AWD Siennas" : ""}:** ${usd(c)} (${usd(lo)} to ${usd(hi)}; ${n} ${fam} of ${colourModel.model.n}). ${lo > 0 ? `${fam} ones ask more than otherwise-equal Siennas.` : hi < 0 ? `${fam} ones ask less than otherwise-equal Siennas.` : "No clear premium either way yet."}`, "");
    }
    out.push(...newCarSection(sienna, pm, live));
    const under = sample.filter((r) => live(r) && r.ever_matched)
      .map((r) => ({ r, gap: modelPrice(r) - model.fitted(pm.row(r)) })).sort((a, b) => a.gap - b.gap).slice(0, 12);
    if (under.length) {
      out.push("### Current matches priced furthest below the model", "", "Compared with otherwise-equal cars from the same kind of seller.", "", ...table(
        ["Car", "Paint", "Miles", "Price + fees", "Vs model", "Where", "Source"],
        under.map(({ r, gap }) => [`[${r.year} ${md(r.trim)}](${r.url})`, md(r.paint ?? r.color_generic), mi(r.last_miles), usd(modelPrice(r)), usd(gap),
          md(r.ship_from ? `ships from ${r.ship_from}` : `${r.distance_mi ?? "?"} mi ${r.seller_state ?? ""}`), r.source]),
      ), "");
    }
  }
  out.push(...rav4Section(rows, live));
  return out.join("\n");
}

/** RAV4 grade in a trim ("XLE Premium AWD" → "XLE Premium"); longer names first so XSE beats SE. */
export function rav4Grade(trim: string): string {
  return /\b(XLE Premium|XSE|SE|XLE|Limited|LE|Woodland|GR Sport)\b/i.exec(trim)?.[1]
    .replace(/\b\w/g, (c) => c.toUpperCase()).replace(/^Xle|^Xse/, (x) => x.toUpperCase()) ?? "other";
}

/**
 * RAV4 Hybrid / Prime (watch-listings.ts COMPARE_ONLY: two rows, never a match): what AWD ones ask
 * by model year and grade, used and new, over every recorded listing (any colour, so the sample is
 * the market), then the used ones that pass every other rule, cheapest first.
 */
function rav4Section(rows: HistRow[], live: (r: HistRow) => boolean): string[] {
  const latest = new Map<string, HistRow>();
  for (const r of rows) if (r.family === "rav4" && r.awd === 1 && (!latest.has(r.vin) || r.id > latest.get(r.vin)!.id)) latest.set(r.vin, r);
  const now = [...latest.values()].filter((r) => live(r) && r.last_price >= 1_000);
  if (!now.length) return [];
  const groups = new Map<string, { used: HistRow[]; fresh: HistRow[] }>();
  for (const r of now) {
    const k = `${r.year} ${rav4Grade(r.trim)}${/prime|plug/i.test(r.model) ? " (Prime)" : ""}`;
    const g = groups.get(k) ?? { used: [], fresh: [] };
    (r.is_new ? g.fresh : g.used).push(r);
    groups.set(k, g);
  }
  const passing = now.filter((r) => !r.is_new && r.reject_reason === "2 rows (for comparison)").sort((a, b) => modelPrice(a) - modelPrice(b));
  return ["### RAV4 Hybrid and Prime for comparison (AWD; two rows, so never a match)", "",
    `Listed now: **${now.length}** AWD (${now.filter((r) => !r.is_new).length} used, ${now.filter((r) => r.is_new).length} new), any colour, from the local cars.com searches and Carvana. Prices with fees, shipping removed.`, "",
    ...table(["Year and grade", "Used", "Used median price + fees", "Used median miles", "New", "New median price + fees"],
      [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([k, g]) => [k, String(g.used.length), usd(median(g.used.map(modelPrice))),
        g.used.length ? mi(Math.round(median(g.used.map((r) => r.last_miles))!)) : "–", String(g.fresh.length), usd(median(g.fresh.map(modelPrice)))])), "",
    `Used RAV4s that pass every other rule (AWD, price, distance, colour): **${passing.length}**, cheapest first.`, "",
    ...table(["Car", "Paint", "Miles", "Price + fees", "Days", "Seller", "Where"],
      passing.slice(0, 20).map((r) => [`[${r.year} ${md(r.model)} ${md(r.trim)}](${r.url})`, md(r.paint ?? r.color_generic), mi(r.last_miles),
        usd(modelPrice(r)), daysText(r), md(r.seller), md(r.ship_from ? `ships from ${r.ship_from}` : `${r.distance_mi ?? "?"} mi ${r.seller_state ?? ""}`)])),
    ""];
}

/**
 * New Siennas in the wanted grades with AWD, at any price (only the local cars.com searches list
 * new cars, so these are within reach): what they ask against Toyota's list MSRP, and against the
 * price model's figure for a used one of the same year and grade with 10k miles at a cars.com
 * dealer. They're kept out of the ranking and the Discord posts.
 */
function newCarSection(sienna: HistRow[], pm: NonNullable<ReturnType<typeof priceModel>>, live: (r: HistRow) => boolean): string[] {
  const latest = new Map<string, HistRow>();
  for (const r of sienna) if (r.is_new && r.awd && WANTED_GRADES.has(r.trim_group) && (!latest.has(r.vin) || r.id > latest.get(r.vin)!.id)) latest.set(r.vin, r);
  const rows = [...latest.values()];
  if (!rows.length) return [];
  const now = rows.filter(live).sort((a, b) => priced(a) - priced(b));
  const sold = rows.filter((r) => r.status === "sold").sort((a, b) => b.ended_at!.localeCompare(a.ended_at!));
  const msrp = (r: HistRow): number | null => r.msrp_build ?? r.msrp_new;
  /** The model's asking price for this car as a used one: same year, grade, AWD, 10k mi, cars.com dealer.
   *  Null for a model year with no used cars in the fit (it would silently price as the base year). */
  const usedTwin = (r: HistRow): number | null => (r.year === pm.base || pm.model.names.includes(String(r.year))
    ? pm.model.fitted(pm.row({ ...r, last_miles: 10_000, source: "cars.com", toyota_cpo: 0 })) : null);
  const groups = new Map<string, HistRow[]>();
  for (const r of now) groups.set(`${r.year} ${r.trim_group}`, [...(groups.get(`${r.year} ${r.trim_group}`) ?? []), r]);
  const out = ["### New Siennas for comparison (AWD, wanted grades, any price; not ranked or announced)", "",
    `Listed now: **${now.length}**. Sold or delisted: **${sold.length}**; ${sellSpeed(sold)}. "Vs MSRP" is the price with fees against Toyota's list price for the year, grade and drive (as built when the build record gives it), before destination. "Used 10k-mi twin" is this model's price for the same year and grade with 10,000 miles at a cars.com dealer.`, "",
    ...table(["Year and grade", "Listed", "Median price + fees", "Median vs MSRP", "Used 10k-mi twin"],
      [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([k, g]) => {
        const p = g.filter((r) => r.last_price >= 1_000);
        const vs = p.filter((r) => msrp(r) != null).map((r) => modelPrice(r) - msrp(r)!);
        return [k, String(g.length), usd(median(p.map(modelPrice))), vs.length ? usd(median(vs)) : "–", p.length ? usd(usedTwin(p[0])) : "–"];
      })), "",
    ...table(["Car", "Paint", "Miles", "Price + fees", "Vs MSRP", "Days", "Seller", "Where"],
      now.map((r) => [`[${r.year} ${md(r.trim)}](${r.url})`, md(r.paint ?? r.color_generic), mi(r.last_miles),
        r.last_price >= 1_000 ? usd(modelPrice(r)) : "not priced", msrp(r) != null && r.last_price >= 1_000 ? usd(modelPrice(r) - msrp(r)!) : "–",
        daysText(r), md(r.seller), md(r.ship_from ? `ships from ${r.ship_from}` : `${r.distance_mi ?? "?"} mi ${r.seller_state ?? ""}`)])),
    ""];
  if (sold.length) {
    out.push("Sold or delisted new Siennas (last asking price; dealers don't publish the sale price):", "", ...table(
      ["Last seen", "Car", "Paint", "Last price", "Cut", "Days", "Seller"],
      sold.slice(0, 30).map((r) => [day(r.ended_at), `[${r.year} ${md(r.trim)}](${r.url})`, md(r.paint ?? r.color_generic), usd(r.last_price),
        cutText(r), daysText(r), md(r.seller)])), "");
  }
  return out;
}

function historyCell(r: HistRow): string {
  return [r.toyota_cpo ? "CPO" : "", r.no_accidents === 1 ? "no acc." : r.no_accidents === 0 ? "acc.?" : "", r.one_owner === 1 ? "1 owner" : "",
    r.prior_use ? md(r.prior_use.toLowerCase()) : ""].filter(Boolean).join(", ");
}

/**
 * The national market section (market.ts tables): used 2021+ Siennas on cars.com by colour for
 * each scope with the change over ~7 days, and the latest weekly shade census by Toyota paint.
 * Empty when no census has run yet.
 */
export function marketSection(db: Database): string[] {
  const has = (t: string): boolean => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
  if (!has("market_counts")) return [];
  const latest = (db.query("SELECT MAX(date) AS d FROM market_counts").get() as { d: string | null }).d;
  if (!latest) return [];
  const weekAgo = new Date(Date.parse(latest) - 7 * DAY).toISOString().slice(0, 10);
  const before = (db.query("SELECT MAX(date) AS d FROM market_counts WHERE date <= ?").get(weekAgo) as { d: string | null }).d;
  const counts = (date: string | null, scope: string, facet: string): Map<string, { name: string; count: number }> =>
    new Map(date ? (db.query("SELECT value, name, count FROM market_counts WHERE date = ? AND scope = ? AND facet = ?").all(date, scope, facet) as { value: string; name: string; count: number }[])
      .map((r) => [r.value, { name: r.name, count: r.count }]) : []);
  const scopes = (db.query("SELECT DISTINCT scope FROM market_counts WHERE date = ? ORDER BY scope").all(latest) as { scope: string }[]).map((r) => r.scope);
  const all = counts(latest, scopes[0], "exterior_color_slugs");
  const total = [...all.values()].reduce((n, r) => n + r.count, 0);
  const prev = counts(before, scopes[0], "exterior_color_slugs");
  const perScope = scopes.map((sc) => counts(latest, sc, "exterior_color_slugs"));
  const out: string[] = [
    `## National market: used 2021+ Siennas on cars.com (${latest})`, "",
    ...table(["Colour", ...scopes, "Share", before && before !== latest ? `Change since ${before}` : "Change"],
      [...all.entries()].sort((a, b) => b[1].count - a[1].count).map(([v, r]) => [
        r.name, ...perScope.map((m) => mi(m.get(v)?.count ?? 0)), `${((100 * r.count) / Math.max(total, 1)).toFixed(1)}%`,
        prev.has(v) && before !== latest ? `${r.count - prev.get(v)!.count >= 0 ? "+" : ""}${r.count - prev.get(v)!.count}` : "–",
      ])),
    "",
  ];
  const cpo = counts(latest, scopes[0], "cpo_program_slugs").get("toyota")?.count;
  const awd = counts(latest, scopes[0], "drivetrain_slugs").get("all_wheel_drive")?.count;
  out.push(`${mi(total)} used 2021+ Siennas listed nationally; ${awd != null ? `${mi(awd)} AWD (${((100 * awd) / Math.max(total, 1)).toFixed(0)}%)` : ""}${cpo != null ? `, ${mi(cpo)} Toyota Certified` : ""}.`, "");

  if (has("market_shades")) {
    const sd = (db.query("SELECT MAX(date) AS d FROM market_shades").get() as { d: string | null }).d;
    if (sd) {
      // Stored names are re-mapped through the current paints.ts, so older snapshots group the same way.
      const raw = db.query("SELECT colour, paint, year, trim_group, awd, count FROM market_shades WHERE date = ?").all(sd) as
        { colour: string; paint: string; year: number; trim_group: string; awd: number; count: number }[];
      const groups = new Map<string, { paint: string; family: string; n: number; awd: number; y0: number; y1: number; trims: Set<string> }>();
      for (const r of raw) {
        const p = r.paint.endsWith("(not named)") ? canonicalPaint(null, r.colour) : canonicalPaint(r.paint, r.colour);
        const g = groups.get(p.name) ?? { paint: p.name, family: p.family, n: 0, awd: 0, y0: r.year, y1: r.year, trims: new Set<string>() };
        g.n += r.count; g.awd += r.awd ? r.count : 0; g.y0 = Math.min(g.y0, r.year); g.y1 = Math.max(g.y1, r.year); g.trims.add(r.trim_group);
        groups.set(p.name, g);
      }
      const shades = [...groups.values()].sort((a, b) => a.family.localeCompare(b.family) || b.n - a.n)
        .map((g) => ({ ...g, trims: [...g.trims].join(",") }));
      const famTotal = new Map<string, number>();
      for (const r of shades) famTotal.set(r.family, (famTotal.get(r.family) ?? 0) + r.n);
      out.push(`### Shades (every card read, ${sd})`, "",
        `cars.com files each car under a generic colour; the paint name comes from the dealer's photo caption. "(not named)" = the caption gives only the generic colour.`, "",
        ...table(["Paint", "Family", "Cars", "AWD", "Share of family", "Years", "Grades"], shades.map((r) => [
          r.paint, r.family, mi(r.n), mi(r.awd), `${((100 * r.n) / Math.max(famTotal.get(r.family) ?? 1, 1)).toFixed(0)}%`,
          r.y0 === r.y1 ? String(r.y0) : `${r.y0}–${r.y1}`, md(r.trims.split(",").sort().join(", ")),
        ])), "");
    }
  }
  return out;
}

/** CSV with every column of HistRow, quoted where needed. */
export function toCsv(rows: HistRow[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]) as (keyof HistRow)[];
  const cell = (v: unknown): string => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

/** Build the CSV and report from the database and write them. Returns the report. */
export function writeAnalysis(dbPath: string, out: { csv?: string; md?: string }): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = loadRows(db);
    const meta = db.query("SELECT MIN(at) AS since, COUNT(*) AS runs FROM runs").get() as { since: string | null; runs: number };
    const vins = (db.query("SELECT COUNT(*) AS n FROM vehicles").get() as { n: number }).n;
    const text = [report(rows, { ...meta, vins }), ...marketSection(db)].join("\n");
    for (const [path, body] of [[out.csv, toCsv(rows)], [out.md, text]] as const) {
      if (!path) continue;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
    return text;
  } finally { db.close(); }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (k: string): string | undefined => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  const db = args.find((a) => !a.startsWith("--")) ?? join(import.meta.dir, "history.db");
  console.log(writeAnalysis(db, { csv: opt("csv"), md: opt("md") }));
}
