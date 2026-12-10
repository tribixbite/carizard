/**
 * Persistent listings inventory for watch-listings.ts (watch/inventory.json, gitignored).
 *
 * Every VIN any search has returned is kept with its latest listing, the verdict against the
 * buyer's criteria, its price history and a status:
 *  - active:  in this run's results.
 *  - missing: absent from this run although every search that has listed it (seenBy, last
 *             SEEN_BY_DAYS) ran completely; fewer than GONE_AFTER_MISSES such runs in a row.
 *             cars.com result sets vary run to run, so one absence is not a sale, and a car also
 *             on Edmunds (every 3 h) isn't counted missing by the hourly runs that skip Edmunds.
 *  - gone:    absent GONE_AFTER_MISSES successful runs in a row; pruned after PRUNE_GONE_DAYS.
 *             Also, with `untracked` set, a car that no search covers any more (its filters were
 *             narrowed, e.g. a colour dropped): it wasn't sold, so it isn't counted as a sale.
 * A VIN only counts as "new" the first time it ever passes the criteria, so a listing that drops
 * out of one scrape and comes back is not re-announced.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Listing, Verdict } from "./watch-listings.ts";

export const GONE_AFTER_MISSES = 3;
export const PRUNE_GONE_DAYS = 30;
/** A price change smaller than this is recorded but not announced. */
export const DROP_NOTIFY_USD = 500;
/** A search that last returned a car longer than this before its last sighting no longer vouches for it. */
export const SEEN_BY_DAYS = 2;
/** Consecutive failed runs after which a search is reported as unhealthy (Discord, log). */
export const HEALTH_ALERT_AFTER = 3;

export type Status = "active" | "missing" | "gone";
export interface PricePoint { t: string; allIn: number }

export interface InvItem {
  vin: string;
  firstSeen: string;
  lastSeen: string;
  /** First run in which the listing passed the criteria; unset while it never has. */
  firstMatched?: string;
  status: Status;
  /** Consecutive successful runs of its search that did not return it. */
  missedRuns: number;
  goneAt?: string;
  /** Gone because no search covers it any more, not because it left the market. */
  untracked?: boolean;
  listing: Listing;
  verdict: Verdict;
  /** One point per price change, oldest first. */
  prices: PricePoint[];
  /**
   * First seen in a baseline run: the inventory's first run, or returned only by searches on their
   * first successful run. Such a car was probably listed before (the sales history's `censored`).
   */
  baseline?: boolean;
  /** Search key ("toyota-sienna@GRR", "carmax-sienna@GRR", "cv-sienna") → last time it returned this VIN. */
  seenBy?: Record<string, string>;
}

/** Run-to-run state of one search, for the source-health alerts. */
export interface SourceHealth {
  /** Consecutive runs in which the search was attempted and failed. */
  fails: number;
  failingSince?: string;
  lastOk?: string;
  lastError?: string;
}

export interface Inventory {
  version: 1;
  lastRun: string | null;
  items: Record<string, InvItem>;
  /** Last start time of each slow source (e.g. "edmunds"), for sources not run every hour. */
  lastRuns?: Record<string, string>;
  /** Search key → health; only searches that were attempted are updated. */
  health?: Record<string, SourceHealth>;
  discord: {
    /** Sienna VINs in ranked order as of the last post, for the ▲/▼ markers. */
    lastRanking: string[];
    lastPost?: string;
  };
}

/** What one run changed, for the markdown, notifications and Discord. */
export interface Changes {
  /** VINs that passed the criteria for the first time ever. */
  newMatches: Set<string>;
  /** VIN → dollars dropped since the previous recorded price (matches only). */
  drops: Map<string, number>;
  /** Matches that just reached "gone". */
  gone: InvItem[];
  /** Matches that were missing or gone and showed up again (not announced as new). */
  back: Set<string>;
  /** Every VIN tracked for the first time this run, match or not (empty on the first run). */
  seenNew: Set<string>;
  /** Every item that reached "gone" this run, match or not (the green tracker's sales). */
  goneAll: InvItem[];
  /** Items ended this run because no search covers them any more (not sales). */
  untracked: number;
}

/** The key a search reports in its ok/error lists for a listing: "searchId@origin", or "searchId". */
export const searchKey = (l: Pick<Listing, "searchId" | "origin">): string => (l.origin ? `${l.searchId}@${l.origin}` : l.searchId);

export const emptyInventory = (): Inventory => ({ version: 1, lastRun: null, items: {}, discord: { lastRanking: [] } });

export const lastPrice = (it: InvItem): number => it.prices[it.prices.length - 1]?.allIn ?? it.listing.allIn;

/** Items still listed (active, or missing for fewer than GONE_AFTER_MISSES runs). */
export const isListed = (it: InvItem): boolean => it.status !== "gone";

/** Shape of the pre-inventory watch/state.json, migrated on first load. */
interface LegacyState {
  lastRun: string | null;
  matches: Record<string, {
    firstSeen: string; lastSeen: string; firstAllIn: number; lastAllIn: number; listing: Listing;
    seating: string; colorNote: string; trimNote?: string;
  }>;
}

/** Load the inventory, or build it from the legacy state file so nothing is re-announced. */
export function loadInventory(path: string, legacyPath: string, family: (l: Listing) => Verdict["family"]): Inventory {
  if (existsSync(path)) {
    const inv = JSON.parse(readFileSync(path, "utf8")) as Inventory;
    // Items written before seenBy vouch only through their kept listing's search.
    for (const it of Object.values(inv.items)) it.seenBy ??= { [searchKey(it.listing)]: it.lastSeen };
    return inv;
  }
  const inv = emptyInventory();
  if (!existsSync(legacyPath)) return inv;
  const old = JSON.parse(readFileSync(legacyPath, "utf8")) as LegacyState;
  inv.lastRun = old.lastRun;
  for (const [vin, e] of Object.entries(old.matches)) {
    const prices: PricePoint[] = [{ t: e.firstSeen, allIn: e.firstAllIn }];
    if (e.lastAllIn !== e.firstAllIn) prices.push({ t: e.lastSeen, allIn: e.lastAllIn });
    inv.items[vin] = {
      vin, firstSeen: e.firstSeen, lastSeen: e.lastSeen, firstMatched: e.firstSeen, status: "active", missedRuns: 0,
      listing: e.listing, prices,
      verdict: { ok: true, reason: "", family: family(e.listing), seating: e.seating, colorNote: e.colorNote, trimNote: e.trimNote ?? "" },
    };
  }
  return inv;
}

export function saveInventory(path: string, inv: Inventory): void {
  writeFileSync(path, JSON.stringify(inv, null, 1));
}

/**
 * Fold one run into the inventory (mutates inv) and report what changed.
 * @param seen     This run's listings, one per VIN (the kept sighting), with their verdicts and the
 *                 keys of every search that returned the VIN this run (default: the kept one's).
 * @param searchOk Whether a search key ran completely this run. A listing counts as missing only
 *                 when every search that has listed it recently did; otherwise it is left as is.
 * @param judge    Re-judges unseen items so criteria changes apply to the whole inventory.
 * @param covers   Whether a search's current filters still take in a listing. An unseen car that
 *                 none of its searches covers is ended as untracked at once, without a sale.
 */
export function reconcile(
  inv: Inventory,
  seen: { l: Listing; v: Verdict; keys?: string[] }[],
  searchOk: (key: string) => boolean,
  judge: (l: Listing) => Verdict,
  now: string,
  covers: (key: string, l: Listing) => boolean = () => true,
): Changes {
  const firstRun = inv.lastRun === null;
  const changes: Changes = { newMatches: new Set(), drops: new Map(), gone: [], back: new Set(), seenNew: new Set(), goneAll: [], untracked: 0 };
  const seenVins = new Set<string>();

  for (const { l, v, keys } of seen) {
    seenVins.add(l.vin);
    // A Carvana car with a purchase pending can't be bought, so it neither matches nor drops.
    const matchable = v.ok && !l.pending;
    let it = inv.items[l.vin];
    if (!it) {
      it = inv.items[l.vin] = {
        vin: l.vin, firstSeen: now, lastSeen: now, status: "active", missedRuns: 0, listing: l, verdict: v,
        prices: [{ t: now, allIn: l.allIn }], ...(firstRun ? { baseline: true } : {}),
      };
      if (!firstRun) changes.seenNew.add(l.vin);
    } else {
      if (it.status !== "active" && it.firstMatched) changes.back.add(l.vin);
      const was = lastPrice(it);
      if (l.allIn !== was) {
        it.prices.push({ t: now, allIn: l.allIn });
        // Announced only as a real cut: same source and a lower asking price. A switch of source or a
        // better fee estimate (CarMax's quoted transfer replacing Edmunds' guess) moves all-in too.
        const cut = it.listing.source === l.source && l.price < it.listing.price;
        if (matchable && it.firstMatched && cut && was - l.allIn >= DROP_NOTIFY_USD) changes.drops.set(l.vin, was - l.allIn);
      }
      Object.assign(it, { lastSeen: now, status: "active" as Status, missedRuns: 0, listing: l, verdict: v });
      delete it.goneAt;
      delete it.untracked;
    }
    it.seenBy ??= {};
    for (const k of keys ?? [searchKey(l)]) it.seenBy[k] = now;
    if (matchable && !it.firstMatched) {
      it.firstMatched = now;
      if (!firstRun) changes.newMatches.add(l.vin);
    }
  }

  const pruneBefore = Date.parse(now) - PRUNE_GONE_DAYS * 86_400_000;
  for (const [vin, it] of Object.entries(inv.items)) {
    if (seenVins.has(vin)) continue;
    it.verdict = judge(it.listing);
    if (it.status === "gone") {
      if (Date.parse(it.goneAt ?? it.lastSeen) < pruneBefore) delete inv.items[vin];
      continue;
    }
    const keys = vouchers(it).filter((k) => covers(k, it.listing));
    if (!keys.length) {
      Object.assign(it, { status: "gone" as Status, goneAt: now, untracked: true });
      changes.untracked++;
      continue;
    }
    if (!keys.every(searchOk)) continue;
    it.missedRuns++;
    if (it.missedRuns >= GONE_AFTER_MISSES) {
      it.status = "gone";
      it.goneAt = now;
      changes.goneAll.push(it);
      if (it.verdict.ok && it.firstMatched) changes.gone.push(it);
    } else {
      it.status = "missing";
    }
  }
  inv.lastRun = now;
  return changes;
}

/** Searches that returned the item within SEEN_BY_DAYS of its last sighting (at least its kept one). */
export function vouchers(it: InvItem): string[] {
  const since = Date.parse(it.lastSeen) - SEEN_BY_DAYS * 86_400_000;
  const keys = Object.entries(it.seenBy ?? {}).filter(([, t]) => Date.parse(t) >= since).map(([k]) => k);
  return keys.length ? keys : [searchKey(it.listing)];
}

/**
 * Fold this run's attempted searches into the health map (mutates inv). Returns the searches that
 * just reached HEALTH_ALERT_AFTER consecutive failures and those that recovered after doing so.
 */
export function updateHealth(inv: Inventory, ok: Iterable<string>, failed: Map<string, string>, now: string): { failing: string[]; recovered: string[] } {
  const h = (inv.health ??= {});
  const out = { failing: [] as string[], recovered: [] as string[] };
  for (const key of ok) {
    if ((h[key]?.fails ?? 0) >= HEALTH_ALERT_AFTER) out.recovered.push(key);
    h[key] = { fails: 0, lastOk: now };
  }
  for (const [key, error] of failed) {
    const cur = h[key] ?? { fails: 0 };
    h[key] = { ...cur, fails: cur.fails + 1, failingSince: cur.failingSince ?? now, lastError: error.slice(0, 300) };
    if (h[key].fails === HEALTH_ALERT_AFTER) out.failing.push(key);
  }
  return out;
}

/** Searches currently at or past HEALTH_ALERT_AFTER consecutive failures. */
export const unhealthy = (inv: Inventory): [string, SourceHealth][] =>
  Object.entries(inv.health ?? {}).filter(([, s]) => s.fails >= HEALTH_ALERT_AFTER);

/** Ranking marker against the previous post: ▲n / ▼n, 🆕 when it wasn't ranked before. */
export function rankMove(prev: string[], vin: string, rank: number): string {
  if (!prev.length) return "";
  const was = prev.indexOf(vin);
  if (was < 0) return "🆕";
  const d = was + 1 - rank;
  return d > 0 ? `▲${d}` : d < 0 ? `▼${-d}` : "";
}
