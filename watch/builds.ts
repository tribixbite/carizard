/**
 * Per-VIN build records from JD Power's free VIN lookup
 * (jdpower.com/cars/vin-lookup-and-decoder/<vin>-vehicle-history-report, 2026-12-08). Fetched
 * with curl: the site answers curl and Python with 200 but Bun's fetch with 403 whatever the
 * headers (its TLS fingerprint, presumably).
 * The page's Next.js payload carries `trimName` ("Woodland Edition AWD 7-Passenger"), `msrp` and
 * `installedOptions` ({groupName, optionCode, optionName}: Toyota paint and interior codes, factory
 * and port accessories) plus `packages`.
 *
 * Coverage is partial: some VINs come back with their full build (paint, interior, accessories,
 * MSRP as built), others only with the base style's standard items and base MSRP. So a missing
 * paint or option here means "not stated", never "not fitted". Toyota's own window-sticker viewer
 * (guest.dealer.toyota.com) loads in a real browser but returned no data for tested VINs.
 * Results are cached per VIN in watch/build-cache.json; failures are retried after a day.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CACHE_PATH = join(import.meta.dir, "build-cache.json");
/** Lookups per run at most, spaced BUILD_GAP_MS apart (the backlog clears over a few runs). */
export const BUILDS_PER_RUN = 40;
const BUILD_GAP_MS = 2_000;
const RETRY_MS = 86_400_000;

export interface BuildOption { group: string; code: string; name: string }

export interface Build {
  /** "Woodland Edition AWD 7-Passenger" — includes the seat count when JD Power knows it. */
  trimName: string | null;
  msrp: number | null;
  paint: { code: string; name: string } | null;
  interior: { code: string; name: string } | null;
  seats: number | null;
  options: BuildOption[];
  packages: string[];
}

interface CacheEntry { build: Build | null; checked: string; error?: string }

/** Parse a JD Power VIN page; null when it has no vehicle (unknown VIN or a layout change). */
export function parseJdPower(html: string): Build | null {
  // The data sits in self.__next_f.push([1,"<JSON-escaped text>"]) chunks; join and unescape them.
  const txt = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map((m) => {
    try { return JSON.parse(`"${m[1]}"`) as string; } catch { return ""; }
  }).join("");
  const opts = /"installedOptions":(\[.*?\])\s*,\s*"packages":(\[.*?\])/.exec(txt);
  const trimName = /"trimName":"([^"]*)"/.exec(txt)?.[1]?.trim() ?? null;
  if (!opts && !trimName) return null;
  let raw: { groupName?: string; optionCode?: string; optionName?: string }[] = [];
  let packages: { name?: string }[] = [];
  try { raw = JSON.parse(opts?.[1] ?? "[]"); packages = JSON.parse(opts?.[2] ?? "[]"); } catch { /* keep empty */ }
  const options = raw.map((o) => ({ group: o.groupName ?? "", code: o.optionCode ?? "", name: o.optionName ?? "" }));
  const pick = (group: string): { code: string; name: string } | null => {
    const o = options.find((x) => x.group === group);
    return o ? { code: o.code, name: o.name } : null;
  };
  const msrp = Number(/"msrp":([\d.]+)/.exec(txt)?.[1] ?? NaN);
  return {
    trimName, msrp: Number.isFinite(msrp) && msrp > 0 ? msrp : null,
    paint: pick("Paint"),
    // The interior colour is the "Interior" option with a short numeric code (e.g. 22 Black).
    interior: (() => { const o = options.find((x) => x.group === "Interior" && /^\w{2}$/.test(x.code) && !/cable|mat|net|tray/i.test(x.name)); return o ? { code: o.code, name: o.name } : null; })(),
    seats: Number(/(\d)-Passenger/i.exec(trimName ?? "")?.[1] ?? NaN) || null,
    options, packages: packages.map((p) => p.name ?? "").filter(Boolean),
  };
}

let cache: Record<string, CacheEntry> | null = null;
const load = (): Record<string, CacheEntry> => (cache ??= existsSync(CACHE_PATH) ? JSON.parse(readFileSync(CACHE_PATH, "utf8")) : {});

/** The cached build for a VIN, if any lookup succeeded. */
export const buildOf = (vin: string): Build | null => load()[vin]?.build ?? null;

/**
 * GET a page with curl; resolves with the HTTP status and body. Sites behind Cloudflare (JD Power,
 * AutoTempest) answer curl but challenge Bun's fetch ("Just a moment…", 403), presumably on its
 * TLS fingerprint.
 */
export async function curlGet(url: string, userAgent: string, headers: Record<string, string> = {}, timeoutS = 30): Promise<{ status: number; body: string }> {
  const h = Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]);
  const p = Bun.spawn(["curl", "-s", "-L", "--max-time", String(timeoutS), "-A", userAgent, ...h, "-w", "\n%{http_code}", url], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  const cut = out.lastIndexOf("\n");
  return { status: Number(out.slice(cut + 1)) || 0, body: out.slice(0, cut) };
}

/**
 * Look up builds for VINs not cached yet (or failed over a day ago), in the given priority order,
 * at most BUILDS_PER_RUN. Returns how many were looked up.
 */
export async function fetchBuilds(vins: string[], userAgent: string, log: (m: string) => void): Promise<number> {
  const c = load();
  const due = [...new Set(vins)].filter((v) => !c[v] || (!c[v].build && Date.now() - Date.parse(c[v].checked) > RETRY_MS)).slice(0, BUILDS_PER_RUN);
  let found = 0, tried = 0;
  for (const vin of due) {
    tried++;
    try {
      const r = await curlGet(`https://www.jdpower.com/cars/vin-lookup-and-decoder/${vin.toLowerCase()}-vehicle-history-report`, userAgent);
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const build = parseJdPower(r.body);
      c[vin] = { build, checked: new Date().toISOString(), ...(build ? {} : { error: "no vehicle on the page" }) };
      if (build) found++;
    } catch (e) {
      c[vin] = { build: null, checked: new Date().toISOString(), error: (e as Error).message };
      if (/HTTP (403|429)/.test((e as Error).message)) { log(`builds: JD Power refused (${(e as Error).message}); stopping for this run`); break; }
    }
    await Bun.sleep(BUILD_GAP_MS);
  }
  if (tried) {
    writeFileSync(CACHE_PATH, JSON.stringify(c));
    log(`builds: ${tried} VINs looked up on JD Power, ${found} with data`);
  }
  return tried;
}
