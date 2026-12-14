/**
 * 2027 Sienna tracker on toyota.com's dealer inventory (every Toyota dealer's stock, cars still in
 * build or in transit included), run every 10 minutes by watch/run-toyota-2027.sh.
 *
 * - Tracks every 2027 Sienna within TRACK_RADIUS_MI of Grand Rapids (49506) or DTW (48242):
 *   first/last seen, price history, pre-sold flag, and "gone" once GONE_AFTER_MISSES successful
 *   runs in a row don't list it. Gone means sold and delivered, or moved to a dealer outside the
 *   area; toyota.com doesn't say which.
 * - Alerts (urgent Termux notification + Discord post that pings the buyer) the first time a car
 *   that the buyer wants is listed and not pre-sold: an XSE or Woodland Edition in Cement,
 *   Blueprint or Storm Cloud within ALERT_RADIUS_MI of either point. A wanted car that was pre-sold
 *   alerts if the pre-sale falls through. The first run only records a baseline.
 * - Writes the full table to watch/toyota-2027.md and .csv after every run.
 *
 * toyota.com's GraphQL inventory API answers only with an `x-aws-waf-token` header, which the page's
 * own AwsWafIntegration script issues, so the query runs inside a toyota.com tab on the LAN phone's
 * Chrome (sources.ts openPhoneChrome).
 *
 * Usage:  env -u BUN_BINARY_PATH bun watch/toyota-2027.ts [--no-alert] [--seed=<toyota.com JSON dump>]
 *   --seed  records an earlier dump (an array of vehicleSummary objects with dist_<zip> fields) as a
 *           prior run, so cars it had and today's run lacks count as missed once.
 * Discord ping: the buyer's numeric Discord user id in watch/discord-mention.id (gitignored) or
 * WATCH_DISCORD_MENTION; without it the post names @tribixbite as plain text, which doesn't ping.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPhoneChrome } from "./sources.ts";
import { termuxNotify } from "./watch-listings.ts";

const DIR = import.meta.dir;
const STATE_PATH = join(DIR, "toyota-2027.json");
const REPORT_MD = join(DIR, "toyota-2027.md");
const REPORT_CSV = join(DIR, "toyota-2027.csv");
const DISCORD_URL_PATH = join(DIR, "discord-webhook.url");
const MENTION_PATH = join(DIR, "discord-mention.id");

/** Query points: the buyer's home area and Detroit Metro Airport. */
const ORIGINS = { GRR: "49506", DTW: "48242" } as const;
type OriginKey = keyof typeof ORIGINS;
const TRACK_RADIUS_MI = 150;
const ALERT_RADIUS_MI = 80;
const MODEL_YEAR = 2027;
/** Grades the buyer wants, as toyota.com names them. */
const WANTED_GRADES = new Set(["XSE", "Woodland Edition"]);
/** Wanted paints by Toyota colour code (names as a fallback): Cement, Blueprint, Storm Cloud. */
const WANTED_PAINT_CODES = new Set(["01H5", "08X8", "01L6"]);
const WANTED_PAINT_NAME = /cement|blueprint|storm\s*cloud/i;
/** Runs (10 min apart) a car must be missing from before it counts as gone. */
const GONE_AFTER_MISSES = 3;
/** Consecutive failed runs before Discord hears about it (once per streak). */
const FAIL_ALERT_AFTER = 3;
const PAGE_SIZE = 250;
const MAX_PAGES = 10;
const SEARCH_PAGE = `https://www.toyota.com/search-inventory/model/sienna/?zipcode=${ORIGINS.GRR}`;
const GRAPHQL_URL = "https://api.search-inventory.toyota.com/graphql";

/** The fields of toyota.com's `locateVehiclesByZip` this tracker reads. */
const QUERY = `query getVehicles($zipCode: String, $seriesCodes: String, $themeFullName: String, $distance: Int, $pageSize: Int, $pageNo: Int) {
  locateVehiclesByZip(zipCode: $zipCode, seriesCodes: $seriesCodes, brand: $themeFullName, distance: $distance,
    interiorMedia: false, exteriorMedia: false, isSmartPathOnly: false, pageSize: $pageSize, pageNo: $pageNo) {
    vehicleSummary {
      vin year inventoryStatus isPreSold grade stockNum distance
      model { marketingName }
      dealerCd dealerMarketingName dealerWebsite isSmartPath
      price { advertizedPrice totalMsrp baseMsrp dioTotalMsrp }
      intColor { colorCd marketingName }
      extColor { colorCd marketingName }
      drivetrain { code }
      options { optionCd marketingName }
    }
  }
}`;

/** One car as the API returns it (the subset QUERY asks for). */
export interface ApiVehicle {
  vin: string;
  year: number;
  inventoryStatus: string | null;
  isPreSold: boolean | null;
  grade: string | null;
  stockNum?: string | null;
  distance: number | null;
  model?: { marketingName?: string | null } | null;
  dealerCd: string;
  dealerMarketingName: string;
  dealerWebsite?: string | null;
  isSmartPath?: boolean | null;
  price?: { advertizedPrice?: number | null; totalMsrp?: number | null; baseMsrp?: number | null; dioTotalMsrp?: number | null } | null;
  intColor?: { colorCd?: string | null; marketingName?: string | null } | null;
  extColor?: { colorCd?: string | null; marketingName?: string | null } | null;
  drivetrain?: { code?: string | null } | null;
  options?: { optionCd?: string | null; marketingName?: string | null }[] | null;
}

/** One sighting: the API record plus its distance from each origin that listed it. */
export interface Sighting { v: ApiVehicle; dist: Partial<Record<OriginKey, number>> }

export type CarStatus = "available" | "presold" | "gone";

/** A tracked car. */
export interface Car {
  vin: string;
  grade: string;
  paint: string;
  paintCd: string;
  interior: string;
  drivetrain: string;
  dealer: string;
  dealerCd: string;
  dealerWebsite: string | null;
  isSmartPath: boolean;
  dist: Partial<Record<OriginKey, number>>;
  msrp: number | null;
  price: number | null;
  /** Accessories the dealer or port added, by name. */
  options: string[];
  /** toyota.com's build/transit text with its availability estimate. */
  statusText: string;
  status: CarStatus;
  firstSeen: string;
  lastSeen: string;
  missedRuns: number;
  presoldAt?: string;
  goneAt?: string;
  /** When the alert went out; "baseline" for wanted cars already listed when tracking began. */
  alertedAt?: string;
  prices: { at: string; price: number | null; msrp: number | null }[];
}

export interface TrackerState {
  runs: number;
  lastRun?: string;
  failStreak: number;
  failAlerted: boolean;
  cars: Record<string, Car>;
}

const emptyState = (): TrackerState => ({ runs: 0, failStreak: 0, failAlerted: false, cars: {} });

function log(msg: string): void { console.log(`${new Date().toISOString()} toyota-2027: ${msg}`); }

/** Nearest of the two origins, as "12 mi GRR". */
export function nearest(dist: Partial<Record<OriginKey, number>>): { key: OriginKey; mi: number } | null {
  const best = (Object.entries(dist) as [OriginKey, number][]).sort((a, b) => a[1] - b[1])[0];
  return best ? { key: best[0], mi: best[1] } : null;
}

/** True for the cars the buyer asked to be alerted about (ignoring pre-sale). */
export function wanted(c: Pick<Car, "grade" | "paint" | "paintCd" | "dist">): boolean {
  const near = nearest(c.dist);
  return WANTED_GRADES.has(c.grade)
    && (WANTED_PAINT_CODES.has(c.paintCd) || WANTED_PAINT_NAME.test(c.paint))
    && near !== null && near.mi <= ALERT_RADIUS_MI;
}

/** toyota.com marks extra-cost paints "[extra_cost_color]" in the name; strip it. */
const cleanName = (s: string | null | undefined): string => (s ?? "").replace(/\s*\[[^\]]*\]/g, "").trim();

/** Merge one run's sightings into the state. Returns the VINs that should alert now. */
export function reconcile(state: TrackerState, seen: Map<string, Sighting>, now: string): string[] {
  const baseline = state.runs === 0;
  const alerts: string[] = [];
  for (const [vin, { v, dist }] of seen) {
    const price = v.price?.advertizedPrice ?? null;
    const msrp = v.price?.totalMsrp ?? null;
    const fields = {
      grade: v.grade ?? cleanName(v.model?.marketingName),
      paint: cleanName(v.extColor?.marketingName),
      paintCd: v.extColor?.colorCd ?? "",
      interior: cleanName(v.intColor?.marketingName),
      drivetrain: v.drivetrain?.code ?? "",
      dealer: v.dealerMarketingName,
      dealerCd: v.dealerCd,
      dealerWebsite: v.dealerWebsite ?? null,
      isSmartPath: Boolean(v.isSmartPath),
      dist,
      msrp,
      price,
      options: (v.options ?? []).map((o) => cleanName(o.marketingName)).filter(Boolean),
      statusText: v.inventoryStatus ?? "",
    };
    const presold = Boolean(v.isPreSold);
    let car = state.cars[vin];
    if (!car) {
      car = state.cars[vin] = { vin, ...fields, status: "available", firstSeen: now, lastSeen: now, missedRuns: 0, prices: [] };
    } else {
      Object.assign(car, fields, { lastSeen: now, missedRuns: 0 });
      delete car.goneAt;
    }
    if (presold) car.presoldAt ??= now; else delete car.presoldAt;
    car.status = presold ? "presold" : "available";
    const last = car.prices.at(-1);
    if (!last || last.price !== price || last.msrp !== msrp) car.prices.push({ at: now, price, msrp });
    if (car.status === "available" && wanted(car) && !car.alertedAt) {
      if (baseline) car.alertedAt = "baseline";
      else { car.alertedAt = now; alerts.push(vin); }
    }
  }
  for (const car of Object.values(state.cars)) {
    if (seen.has(car.vin) || car.status === "gone") continue;
    if (++car.missedRuns >= GONE_AFTER_MISSES) { car.status = "gone"; car.goneAt = now; }
  }
  state.runs++;
  state.lastRun = now;
  return alerts;
}

/** Fold an earlier toyota.com dump (array of vehicleSummary with dist_<zip>) into sightings. */
export function sightingsFromDump(rows: (ApiVehicle & Record<string, unknown>)[]): Map<string, Sighting> {
  const out = new Map<string, Sighting>();
  for (const r of rows) {
    if (r.year !== MODEL_YEAR) continue;
    const dist: Partial<Record<OriginKey, number>> = {};
    for (const [k, zip] of Object.entries(ORIGINS) as [OriginKey, string][]) {
      const d = r[`dist_${zip}`];
      if (typeof d === "number" && d <= TRACK_RADIUS_MI) dist[k] = d;
    }
    if (Object.keys(dist).length) out.set(r.vin, { v: r, dist });
  }
  return out;
}

/** Query toyota.com from both origins through the phone's Chrome. */
async function fetchSightings(): Promise<Map<string, Sighting>> {
  const chrome = await openPhoneChrome(log);
  const seen = new Map<string, Sighting>();
  try {
    for (const [key, zip] of Object.entries(ORIGINS) as [OriginKey, string][]) {
      for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
        const r = await chrome.evaluate(SEARCH_PAGE, async (a: { url: string; body: string }) => {
          const w = window as unknown as { AwsWafIntegration?: { getToken: () => Promise<string> } };
          // The WAF script loads after the page; wait up to 30 s for it, then 20 s for a token.
          for (let i = 0; i < 30 && !w.AwsWafIntegration; i++) await new Promise((ok) => setTimeout(ok, 1000));
          if (!w.AwsWafIntegration) return { status: 0, text: "AwsWafIntegration never loaded" };
          const token = await Promise.race([w.AwsWafIntegration.getToken(), new Promise<string>((ok) => setTimeout(() => ok(""), 20_000))]);
          if (!token) return { status: 0, text: "no WAF token in 20 s" };
          const res = await fetch(a.url, { method: "POST", headers: { "content-type": "application/json", "x-aws-waf-token": token }, body: a.body });
          return { status: res.status, text: await res.text() };
        }, {
          url: GRAPHQL_URL,
          body: JSON.stringify({ query: QUERY, variables: { zipCode: zip, seriesCodes: "sienna", themeFullName: "TOYOTA", distance: TRACK_RADIUS_MI, pageSize: PAGE_SIZE, pageNo } }),
        });
        // 202 with an empty body is the WAF refusing the request.
        if (r.status !== 200 || !r.text) throw new Error(`toyota.com ${zip} page ${pageNo}: HTTP ${r.status} ${r.text.slice(0, 160)}`);
        const json = JSON.parse(r.text) as { data?: { locateVehiclesByZip?: { vehicleSummary?: ApiVehicle[] } }; errors?: { message: string }[] };
        if (json.errors?.length) throw new Error(`toyota.com ${zip}: ${json.errors[0].message}`);
        const list = json.data?.locateVehiclesByZip?.vehicleSummary ?? [];
        for (const v of list) {
          if (v.year !== MODEL_YEAR || v.distance == null) continue;
          const prev = seen.get(v.vin);
          seen.set(v.vin, { v, dist: { ...(prev?.dist ?? {}), [key]: v.distance } });
        }
        log(`${key} ${zip} page ${pageNo}: ${list.length} Siennas`);
        if (list.length < PAGE_SIZE) break;
      }
    }
  } finally {
    await chrome.close();
  }
  return seen;
}

/** Discord webhook URL (env wins) and the buyer's Discord user id, if configured. */
function discordConfig(): { url: string; mention: string | null } {
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").trim() : "");
  const url = process.env.DISCORD_WEBHOOK_URL ?? read(DISCORD_URL_PATH);
  const id = process.env.WATCH_DISCORD_MENTION ?? read(MENTION_PATH);
  return { url, mention: /^\d{15,21}$/.test(id) ? id : null };
}

export async function postDiscord(content: string, ping: boolean): Promise<void> {
  const { url, mention } = discordConfig();
  if (!url) { log("discord: no webhook URL configured, skipped"); return; }
  const who = ping ? (mention ? `<@${mention}> ` : "@tribixbite ") : "";
  const body = JSON.stringify({
    username: "Sienna 2027 watch",
    content: (who + content).slice(0, 2000),
    allowed_mentions: { users: ping && mention ? [mention] : [] },
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(30_000) }).catch((e: Error) => e);
    if (!(res instanceof Error) && res.ok) { log(`discord: posted (${content.length} chars)`); return; }
    log(`discord: ${res instanceof Error ? res.message : `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`}`);
    await Bun.sleep(3_000);
  }
}

const usd = (n: number | null): string => (n == null ? "?" : `$${n.toLocaleString("en-US")}`);
const vsMsrp = (c: Car): string => {
  if (c.price == null || c.msrp == null) return "";
  const d = c.price - c.msrp;
  return d === 0 ? "at MSRP" : `${d > 0 ? "+" : "−"}${usd(Math.abs(d))} vs MSRP`;
};
const distText = (c: Car): string =>
  (Object.entries(c.dist) as [OriginKey, number][]).sort((a, b) => a[1] - b[1]).map(([k, mi]) => `${mi} mi ${k}`).join(", ");
/** The dealer's SmartPath page for the car (SmartPath dealers), else the dealer's site. */
export function carLink(c: Pick<Car, "vin" | "dealerCd" | "dealerWebsite" | "isSmartPath">): string {
  const site = c.dealerWebsite?.replace(/\/+$/, "") ?? "";
  if (c.isSmartPath && /^https:\/\/www\./.test(site)) {
    return `${site.replace("https://www.", "https://smartpath.")}/inventory/details?source=t3&dealerCd=${c.dealerCd}&vin=${c.vin}&type=new`;
  }
  return site || `https://www.toyota.com/search-inventory/model/sienna/?zipcode=${ORIGINS.GRR}`;
}
const eta = (s: string): string => /availability ([\d/]+(?: - [\d/]+)?)/.exec(s)?.[1] ?? (/transit/i.test(s) ? "in transit" : /build/i.test(s) ? "in build" : s ? s : "on the lot");

/** Alert for one newly listed wanted car. */
async function alert(c: Car): Promise<void> {
  const title = `2027 Sienna ${c.grade} ${c.paint} at ${c.dealer}`;
  const line = `${usd(c.price)} (${vsMsrp(c)}), ${distText(c)}, ${eta(c.statusText)}, VIN ${c.vin}`;
  const link = carLink(c);
  const ok = await termuxNotify({ id: `sienna27-${c.vin}`, title, content: line, action: `termux-open-url ${link}`, urgent: true });
  if (!ok) log("notification: Termux:API didn't answer in time");
  await postDiscord(`🚨 **${title}**\n${line}\nInterior: ${c.interior || "?"}${c.options.length ? `; accessories: ${c.options.join(", ")}` : ""}\n<${link}>`, true);
}

const STATUS_ORDER: Record<CarStatus, number> = { available: 0, presold: 1, gone: 2 };

/** The full table as markdown and CSV. */
export function renderReports(state: TrackerState): { md: string; csv: string } {
  const cars = Object.values(state.cars).sort((a, b) =>
    STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (nearest(a.dist)?.mi ?? 999) - (nearest(b.dist)?.mi ?? 999) || a.dealer.localeCompare(b.dealer));
  const count = (s: CarStatus) => cars.filter((c) => c.status === s).length;
  const head = ["Status", "Wanted", "Dealer", "Distance", "Grade", "Drive", "Paint", "Interior", "Price", "MSRP", "vs MSRP", "Availability", "First seen", "Pre-sold since", "Gone since", "VIN", "Link"];
  const row = (c: Car) => [c.status, wanted(c) ? "yes" : "", c.dealer, distText(c), c.grade, c.drivetrain, c.paint, c.interior,
    usd(c.price), usd(c.msrp), vsMsrp(c), eta(c.statusText), c.firstSeen.slice(0, 16).replace("T", " "),
    c.presoldAt?.slice(0, 16).replace("T", " ") ?? "", c.goneAt?.slice(0, 16).replace("T", " ") ?? "", c.vin, carLink(c)];
  const md = [
    `# 2027 Siennas within ${TRACK_RADIUS_MI} mi of Grand Rapids or DTW (toyota.com)`,
    "",
    `Updated ${state.lastRun ?? "never"} UTC after ${state.runs} runs. ${count("available")} available, ${count("presold")} pre-sold, ${count("gone")} gone (sold, or moved out of the area).`,
    `Wanted = XSE or Woodland Edition in Cement, Blueprint or Storm Cloud within ${ALERT_RADIUS_MI} mi.`,
    "",
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...cars.map((c) => `| ${row(c).map((x) => x.replace(/\|/g, "/")).join(" | ")} |`),
    "",
  ].join("\n");
  const q = (x: string) => (/[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x);
  const csv = [head, ...cars.map(row)].map((r) => r.map(q).join(",")).join("\n") + "\n";
  return { md, csv };
}

function loadState(): TrackerState {
  return existsSync(STATE_PATH) ? { ...emptyState(), ...JSON.parse(readFileSync(STATE_PATH, "utf8")) as TrackerState } : emptyState();
}

/** Write through a temp file so a crash mid-write can't leave half a state file. */
function saveAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const noAlert = args.includes("--no-alert");
  const seedPath = args.find((a) => a.startsWith("--seed="))?.slice("--seed=".length);
  const state = loadState();
  if (seedPath) {
    if (state.runs) throw new Error("--seed only applies before the first run");
    const at = new Date(Bun.file(seedPath).lastModified).toISOString();
    reconcile(state, sightingsFromDump(JSON.parse(readFileSync(seedPath, "utf8"))), at);
    log(`seeded ${Object.keys(state.cars).length} cars from ${seedPath} as of ${at}`);
  }
  let seen: Map<string, Sighting>;
  try {
    seen = await fetchSightings();
  } catch (e) {
    state.failStreak++;
    log(`ERROR ${(e as Error).message} (failed ${state.failStreak} runs in a row)`);
    if (state.failStreak >= FAIL_ALERT_AFTER && !state.failAlerted && !noAlert) {
      await postDiscord(`⚠️ 2027 Sienna watch: toyota.com query failing ${state.failStreak} runs in a row: ${(e as Error).message.slice(0, 300)}`, false);
      state.failAlerted = true;
    }
    saveAtomic(STATE_PATH, JSON.stringify(state, null, 1));
    process.exit(1);
  }
  if (state.failAlerted && !noAlert) await postDiscord(`✅ 2027 Sienna watch works again after ${state.failStreak} failed runs.`, false);
  state.failStreak = 0;
  state.failAlerted = false;
  const now = new Date().toISOString();
  const wasBaseline = state.runs === 0;
  const alerts = reconcile(state, seen, now);
  saveAtomic(STATE_PATH, JSON.stringify(state, null, 1));
  const { md, csv } = renderReports(state);
  saveAtomic(REPORT_MD, md);
  saveAtomic(REPORT_CSV, csv);
  const cars = Object.values(state.cars);
  log(`${seen.size} listed now; tracked ${cars.length}: ${cars.filter((c) => c.status === "available").length} available, `
    + `${cars.filter((c) => c.status === "presold").length} pre-sold, ${cars.filter((c) => c.status === "gone").length} gone; `
    + `${wasBaseline ? "baseline run, no alerts" : `${alerts.length} new wanted`}`);
  for (const vin of alerts) {
    const c = state.cars[vin];
    log(`ALERT ${c.grade} ${c.paint} ${c.dealer} ${usd(c.price)} ${vin}`);
    if (!noAlert) await alert(c);
  }
  process.exit(0); // puppeteer can leave handles open
}

if (import.meta.main) await main();
