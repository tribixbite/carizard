/**
 * Sales history for watch-listings.ts: an SQLite database (watch/history.db, gitignored) that
 * keeps every VIN the watcher has seen, forever (the inventory prunes gone cars after 30 days).
 *
 *  - vehicles:     one row per VIN with its latest specs (year, trim, drivetrain, paint, interior,
 *                  CPO and history flags, the criteria verdict) and first/last sighting.
 *  - episodes:     one row per time on the market: from first sighting to the run in which the
 *                  inventory declared it gone (sold or delisted; `ended_at` is its last sighting).
 *                  `end_reason` 'untracked' = no search covers it any more, so not a sale.
 *                  A car back within RELIST_GAP_DAYS reopens its episode; later, it's a relisting.
 *                  `censored` = probably already listed when first seen, so days listed is a floor:
 *                  first seen in a baseline run (the inventory's first, or only by a search on its
 *                  first run) or in a run that first saw BURST_NEW_VINS or more VINs, i.e. one that
 *                  widened coverage (normal runs see 1-7). A source's own listing date overrides.
 *  - observations: one row per change of source, price, all-in, mileage or pending state.
 *  - runs, searches: what each run read; when each search first and last succeeded.
 *
 * Synced from the inventory at the end of every run (recordHistory); the first sync backfills
 * from the inventory's own price history.
 */
import { Database } from "bun:sqlite";
import type { InvItem, Inventory } from "./inventory.ts";

import { canonicalPaint } from "./paints.ts";
import type { Listing } from "./watch-listings.ts";

/** A car gone at most this long that comes back continues its episode; later it is a relisting. */
export const RELIST_GAP_DAYS = 14;
/** A run that first saw this many VINs widened coverage (normal hourly runs see 1-7 new VINs). */
export const BURST_NEW_VINS = 10;

export interface RunSummary {
  at: string; seen: number; vins: number; ok: string[]; errors: string[];
  /** Listings returned per search id this run. */
  bySource: Record<string, number>;
}

/** Rules from watch-listings.ts, passed in so this module doesn't import its runtime. */
export interface HistoryRules {
  /** Original MSRP (year/grade/drive list price), packages (VIN + build record) and seats. */
  equipment?: (l: Listing) => { msrpNew: number | null; buildMsrp: number | null; packages: string[]; seats: number | null };
  family: (l: Listing) => string | null;
  awd: (l: Listing) => boolean | null;
  green: (l: Listing) => boolean;
  toyotaCpo: (l: Listing) => boolean;
  /** Unsold new car (watch-listings.ts isNewCar). */
  isNew?: (l: Listing) => boolean;
}

export interface SyncStats { episodesOpened: number; episodesClosed: number; episodesReopened: number; observations: number }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  at TEXT PRIMARY KEY, seen INTEGER, vins INTEGER, ok TEXT, errors TEXT, by_source TEXT);
CREATE TABLE IF NOT EXISTS searches (key TEXT PRIMARY KEY, first_ok TEXT NOT NULL, last_ok TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vehicles (
  vin TEXT PRIMARY KEY, year INTEGER, make TEXT, model TEXT, family TEXT, trim TEXT, trim_source TEXT, trim_listed TEXT,
  drivetrain TEXT, awd INTEGER, fuel TEXT, paint TEXT, color_generic TEXT, green INTEGER, interior TEXT,
  cpo INTEGER, toyota_cpo INTEGER, no_accidents INTEGER, one_owner INTEGER, clean_title INTEGER, personal_use INTEGER,
  prior_use TEXT, seating TEXT, matched INTEGER, reject_reason TEXT, specs TEXT, first_seen TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY, vin TEXT NOT NULL, source TEXT, sources TEXT, seller TEXT,
  seller_city TEXT, seller_state TEXT, seller_zip TEXT, distance_mi INTEGER, origin TEXT, ship_from TEXT, ship_price INTEGER,
  url TEXT, listed_at TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, ended_at TEXT, end_detected TEXT,
  censored INTEGER, first_price INTEGER, last_price INTEGER, first_all_in INTEGER, last_all_in INTEGER,
  min_all_in INTEGER, max_all_in INTEGER, first_miles INTEGER, last_miles INTEGER,
  deal_rating TEXT, below_market INTEGER, matched INTEGER, pending INTEGER);
CREATE INDEX IF NOT EXISTS episodes_vin ON episodes(vin, id);
CREATE TABLE IF NOT EXISTS observations (
  episode_id INTEGER NOT NULL, at TEXT NOT NULL, source TEXT, price INTEGER, all_in INTEGER, miles INTEGER, pending INTEGER);
CREATE INDEX IF NOT EXISTS observations_episode ON observations(episode_id, at);
`;

export interface EpisodeRow {
  id: number; vin: string; source: string; first_seen: string; last_seen: string; ended_at: string | null;
  last_price: number; last_all_in: number; min_all_in: number; max_all_in: number; last_miles: number; matched: number;
}

const bool = (b: boolean | null | undefined): number | null => (b == null ? null : b ? 1 : 0);
const hours = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 3_600_000;

/** Columns added after the first release, created on databases that predate them. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["vehicles", "paint_name", "TEXT"], ["vehicles", "paint_family", "TEXT"],
  ["vehicles", "msrp_new", "INTEGER"], ["vehicles", "msrp_build", "INTEGER"], ["vehicles", "packages", "TEXT"], ["vehicles", "seats", "INTEGER"],
  ["vehicles", "is_new", "INTEGER"], ["episodes", "end_reason", "TEXT"],
];

export function openHistory(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  for (const [table, column, type] of ADDED_COLUMNS) {
    const cols = (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  return db;
}

/**
 * Fold the inventory's current state into the database (one transaction) and record the run.
 * Every inventory item is visited: seen ones update their open episode, newly gone ones close
 * it, returning ones reopen it or start a relisting.
 */
export function recordHistory(path: string, inv: Inventory, run: RunSummary, rules: HistoryRules): SyncStats {
  const db = openHistory(path);
  const stats: SyncStats = { episodesOpened: 0, episodesClosed: 0, episodesReopened: 0, observations: 0 };
  try {
    db.transaction(() => syncAll(db, inv, run, rules, stats))();
  } finally { db.close(); }
  return stats;
}

function syncAll(db: Database, inv: Inventory, run: RunSummary, rules: HistoryRules, stats: SyncStats): void {
  db.query("INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?, ?, ?)")
    .run(run.at, run.seen, run.vins, JSON.stringify(run.ok), JSON.stringify(run.errors), JSON.stringify(run.bySource));

  for (const k of run.ok) {
    db.query("INSERT INTO searches VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET last_ok = excluded.last_ok").run(k, run.at, run.at);
  }
  // VINs first seen per run time, to spot coverage bursts (see BURST_NEW_VINS).
  const firstSeenCount = new Map<string, number>();
  for (const it of Object.values(inv.items)) firstSeenCount.set(it.firstSeen, (firstSeenCount.get(it.firstSeen) ?? 0) + 1);
  const burst = (t: string): boolean => (firstSeenCount.get(t) ?? 0) >= BURST_NEW_VINS;

  const latest = db.query("SELECT * FROM episodes WHERE vin = ? ORDER BY id DESC LIMIT 1");
  for (const it of Object.values(inv.items)) {
    upsertVehicle(db, it, rules);
    const ep = latest.get(it.vin) as EpisodeRow | null;
    const seenNow = it.lastSeen === run.at;
    if (!ep) {
      openEpisode(db, it, it.firstSeen, Boolean(it.baseline) || burst(it.firstSeen), true);
      stats.episodesOpened++;
      stats.observations += observe(db, it, true);
    } else if (ep.ended_at == null) {
      updateEpisode(db, ep.id, it);
      if (seenNow) stats.observations += observe(db, it, false);
      if (it.status === "gone") {
        db.query("UPDATE episodes SET ended_at = ?, end_detected = ?, end_reason = ? WHERE id = ?")
          .run(it.lastSeen, it.goneAt ?? run.at, it.untracked ? "untracked" : null, ep.id);
        stats.episodesClosed++;
      }
    } else if (it.status !== "gone" && it.lastSeen > ep.ended_at) {
      if (hours(ep.ended_at, it.lastSeen) <= RELIST_GAP_DAYS * 24) {
        db.query("UPDATE episodes SET ended_at = NULL, end_detected = NULL, end_reason = NULL WHERE id = ?").run(ep.id);
        updateEpisode(db, ep.id, it);
        stats.episodesReopened++;
      } else {
        openEpisode(db, it, it.lastSeen, false, false);
        stats.episodesOpened++;
      }
      stats.observations += observe(db, it, false);
    }
  }
}

function upsertVehicle(db: Database, it: InvItem, rules: HistoryRules): void {
  const l = it.listing, h = l.history;
  const paint = canonicalPaint(l.paint, l.colorGeneric);
  const eq = rules.equipment?.(l) ?? null;
  db.query(`INSERT INTO vehicles VALUES (${Array(35).fill("?").join(",")})
    ON CONFLICT(vin) DO UPDATE SET year=excluded.year, make=excluded.make, model=excluded.model, family=excluded.family,
      trim=excluded.trim, trim_source=excluded.trim_source, trim_listed=excluded.trim_listed, drivetrain=excluded.drivetrain,
      awd=excluded.awd, fuel=excluded.fuel, paint=COALESCE(excluded.paint, vehicles.paint), color_generic=excluded.color_generic,
      green=excluded.green, interior=COALESCE(excluded.interior, vehicles.interior), cpo=COALESCE(excluded.cpo, vehicles.cpo),
      toyota_cpo=excluded.toyota_cpo, no_accidents=COALESCE(excluded.no_accidents, vehicles.no_accidents),
      one_owner=COALESCE(excluded.one_owner, vehicles.one_owner), clean_title=COALESCE(excluded.clean_title, vehicles.clean_title),
      personal_use=COALESCE(excluded.personal_use, vehicles.personal_use), prior_use=COALESCE(excluded.prior_use, vehicles.prior_use),
      seating=excluded.seating, matched=MAX(vehicles.matched, excluded.matched), reject_reason=excluded.reject_reason,
      specs=COALESCE(excluded.specs, vehicles.specs), last_seen=excluded.last_seen,
      paint_name=excluded.paint_name, paint_family=excluded.paint_family, msrp_new=excluded.msrp_new,
      msrp_build=COALESCE(excluded.msrp_build, vehicles.msrp_build), packages=excluded.packages, seats=COALESCE(excluded.seats, vehicles.seats),
      is_new=COALESCE(excluded.is_new, vehicles.is_new)`)
    .run(
      it.vin, l.year, l.make, l.model, rules.family(l), l.trim, l.trimSource ?? null, l.trimListed ?? null,
      l.drivetrain, bool(rules.awd(l)), l.fuel, l.paint, l.colorGeneric, bool(rules.green(l)), l.interior ?? null,
      bool(l.cpo), bool(rules.toyotaCpo(l)), bool(h?.noAccidents), bool(h?.oneOwner), bool(h?.cleanTitle), bool(h?.personalUse),
      h?.priorUse?.length ? h.priorUse.join(",") : null, it.verdict.seating, it.firstMatched ? 1 : 0, it.verdict.ok ? null : it.verdict.reason,
      l.specs ? JSON.stringify(l.specs) : null, it.firstSeen, it.lastSeen, paint.name, paint.family,
      eq?.msrpNew ?? null, eq?.buildMsrp ?? null, eq?.packages.length ? eq.packages.join("; ") : null, eq?.seats ?? l.seatingCapacity ?? null,
      rules.isNew ? bool(rules.isNew(l)) : null,
    );
}

/** Start an episode at `from`; `probablyListedBefore` marks it censored unless the source dates the listing. */
function openEpisode(db: Database, it: InvItem, from: string, probablyListedBefore: boolean, backfill: boolean): void {
  const l = it.listing;
  const censored = !l.listedAt && probablyListedBefore;
  // A first sync replays the inventory's whole price history; a relisting starts at today's price.
  const prices = backfill ? it.prices.map((p) => p.allIn) : [l.allIn];
  db.query(`INSERT INTO episodes (vin, first_seen, last_seen, censored, listed_at, first_price, first_all_in, first_miles,
      min_all_in, max_all_in) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(it.vin, from, it.lastSeen, censored ? 1 : 0, l.listedAt ?? null, l.price, prices[0], l.miles, Math.min(...prices), Math.max(...prices));
  const id = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
  updateEpisode(db, id, it);
  if (backfill && it.prices.length > 1) {
    // Earlier price points from the inventory (all-in only; list price and miles weren't kept).
    for (const p of it.prices.slice(0, -1)) db.query("INSERT INTO observations VALUES (?, ?, NULL, NULL, ?, NULL, NULL)").run(id, p.t, p.allIn);
  }
}

/** Latest facts of the current sighting onto the episode. */
function updateEpisode(db: Database, id: number, it: InvItem): void {
  const l = it.listing;
  db.query(`UPDATE episodes SET source = ?, sources = ?, seller = ?, seller_city = ?, seller_state = ?, seller_zip = ?,
      distance_mi = ?, origin = ?, ship_from = ?, ship_price = ?, url = ?, listed_at = COALESCE(listed_at, ?), last_seen = ?,
      last_price = ?, last_all_in = ?, min_all_in = MIN(min_all_in, ?), max_all_in = MAX(max_all_in, ?), last_miles = ?,
      deal_rating = ?, below_market = ?, matched = MAX(COALESCE(matched, 0), ?), pending = ? WHERE id = ?`)
    .run(
      l.source, [l.source, ...(l.alsoOn ?? [])].join(","), l.seller, l.sellerLoc?.city ?? null, l.sellerLoc?.state ?? null,
      l.sellerLoc?.zip ?? null, l.distanceMi, l.origin, l.shipFrom ?? null, l.shipPrice ?? null, l.url, l.listedAt ?? null,
      it.lastSeen, l.price, l.allIn, l.allIn, l.allIn, l.miles, l.deal?.rating || null, l.deal?.belowMarket ?? null,
      it.verdict.ok ? 1 : 0, l.pending ? 1 : 0, id,
    );
}

/** Add an observation when source, price, all-in, mileage or pending changed; returns 1 if added. */
function observe(db: Database, it: InvItem, force: boolean): number {
  const l = it.listing;
  const ep = db.query("SELECT id FROM episodes WHERE vin = ? ORDER BY id DESC LIMIT 1").get(it.vin) as { id: number };
  const last = db.query("SELECT source, price, all_in, miles, pending FROM observations WHERE episode_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(ep.id) as { source: string | null; price: number | null; all_in: number; miles: number | null; pending: number | null } | null;
  const cur = { source: l.source, price: l.price, all_in: l.allIn, miles: l.miles, pending: l.pending ? 1 : 0 };
  if (!force && last && last.source === cur.source && last.price === cur.price && last.all_in === cur.all_in
    && last.miles === cur.miles && last.pending === cur.pending) return 0;
  db.query("INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?)").run(ep.id, it.lastSeen, cur.source, cur.price, cur.all_in, cur.miles, cur.pending);
  return 1;
}
