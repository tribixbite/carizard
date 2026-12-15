/**
 * Client script for the inventory page (watch/inventory.html). watch-listings.ts transpiles this
 * file with Bun.Transpiler and inlines it, after a <script> that sets window.INVENTORY, so the page
 * is one self-contained file that opens from the phone's Download folder without a server.
 */

/** One inventory row as watch-listings.ts serialises it (see pageRows there). */
export interface PageRow {
  vin: string; status: "active" | "missing" | "gone"; pending: boolean;
  firstSeen: string; firstMatched: string | null; lastSeen: string; goneAt: string | null;
  /** Gone because no search covers it any more (not sold). Optional: older pages lack it. */
  untracked?: boolean;
  prices: { t: string; allIn: number }[];
  ok: boolean; reason: string; family: string | null; seating: string; notes: string[];
  year: number; make: string; model: string; trim: string; paint: string;
  miles: number; allIn: number; priceNote: string; where: string; source: string; url: string; img: string | null;
  /** Site's market verdict, e.g. "Great Deal, $2,946 below market"; null when none given. */
  deal: string | null;
  /** Dollars below the site's market average (negative = above). */
  belowMarket: number | null;
  /** Sienna value score (all-in + tax + miles + lapsed warranties + age + history − grade credit); null for other models. */
  value: number | null;
  /** What the value score adds to the price, e.g. "+$5,250 miles, +$4,500 warranty (basic, powertrain)". */
  valueNote: string | null;
  /** Position in the Discord Sienna ranking, 1-based; null when not ranked (new cars never are). */
  rank: number | null;
  /** An unsold new car (isNewCar): tracked for comparison, not ranked or announced. */
  newCar: boolean;
  /** Tracked for comparison only: a new car, or a model outside the criteria (RAV4: two rows). */
  compare: boolean;
  /** "AWD", "FWD", "4WD", "RWD", or "drive not stated" (Sienna AWD comes from the VIN when unstated). */
  drive: string;
  /** Interior colour and seat material, e.g. "Black · leather" or "Gray · SofTex (synthetic leather), per grade". */
  interior: string;
  /** Original MSRP, VIN packages and build record in one line (Siennas). */
  equipment: string | null;
  /** Standard equipment of its year and grade (Siennas; sienna-reference.json). */
  standard: string[];
}
export interface PageData { generated: string; lastRun: string; rows: PageRow[] }

declare global { interface Window { INVENTORY: PageData } }

// ---------------------------------------------------------------- search

/** A numeric limit such as price<50k: the row's number, the operator and the bound. */
export interface NumLimit { key: NumKey; op: "<" | "<=" | ">" | ">=" | "="; value: number }
/** Row numbers a limit can test. */
export type NumKey = "allIn" | "miles" | "year" | "value" | "days";
/**
 * One search term: its text, whether it excludes, the field it is limited to (null = any), whether
 * it must match a whole word ("=word"), or instead a numeric limit.
 */
export interface Term { text: string; neg: boolean; field: QueryField | null; whole?: boolean; limit?: NumLimit }
/** Field names a word can be limited to with "name:word" (aliases map onto these). */
export type QueryField = "paint" | "interior" | "trim" | "model" | "drive" | "where" | "source" | "vin" | "reason" | "notes";
const FIELD_ALIASES: Record<string, QueryField> = {
  paint: "paint", colour: "paint", color: "paint", exterior: "paint",
  interior: "interior", seats: "interior", seat: "interior", inside: "interior",
  trim: "trim", grade: "trim", model: "model", make: "model", year: "model",
  drive: "drive", drivetrain: "drive", where: "where", dealer: "where", seller: "where", city: "where",
  source: "source", site: "source", vin: "vin", reason: "reason", why: "reason", notes: "notes", note: "notes",
};
const NUM_ALIASES: Record<string, NumKey> = {
  price: "allIn", allin: "allIn", cost: "allIn", mi: "miles", miles: "miles", mileage: "miles", odo: "miles",
  year: "year", yr: "year", value: "value", score: "value", days: "days", age: "days",
};

const DRIVE_WORDS = /^(awd|fwd|rwd|4wd)$/i;
/** Seat-material words look only at the interior: "leather" mustn't match "leather-wrapped steering wheel". */
const MATERIAL_WORDS = /^(leather|leatherette|softex|cloth|fabric)$/i;

/** "50k" → 50000, "49,500" → 49500, "2023" → 2023; NaN when not a number. */
const parseNumber = (s: string): number => {
  const m = /^(\d[\d,]*(?:\.\d+)?)(k)?$/i.exec(s.replace(/^\$/, ""));
  return m ? Number(m[1].replace(/,/g, "")) * (m[2] ? 1000 : 1) : NaN;
};

/**
 * Parse the search box.
 * - Words separated by spaces must all match (AND), in any field.
 * - "quoted words" match as one phrase; =word matches a whole word only (=leather skips leatherette).
 * - A leading "-" excludes.
 * - field:word limits a word to one field (paint:, interior:, trim:, drive:, dealer:, source:, …).
 * - price<50k, mi<=30000, year>=2023, value<55k, days>30 limit a number (<, <=, >, >=, =).
 * - A comma, "|" or the word "or" separates alternatives (OR).
 * Returns the alternatives, each a list of terms; an empty list means no filter.
 */
export function parseQuery(q: string): Term[][] {
  const groups: Term[][] = [[]];
  // Tokens: a numeric limit; or optional "-", optional "field:", optional "=", then a quoted phrase
  // or a bare word; or a separator.
  const re = /(-?)([a-z]+)(<=|>=|<|>|=)(\$?[\d.,]+k?)(?=[\s,|]|$)|(-?)(?:([a-z]+):)?(=?)(?:"([^"]*)"?|([^\s,|"]+))|([,|])/gi;
  for (const m of q.matchAll(re)) {
    const cur = groups[groups.length - 1];
    if (m[2]) {
      const key = NUM_ALIASES[m[2].toLowerCase()], value = parseNumber(m[4]);
      if (key && Number.isFinite(value)) { cur.push({ text: m[0].toLowerCase(), neg: m[1] === "-", field: null, limit: { key, op: m[3] as NumLimit["op"], value } }); continue; }
      // Not a known number name: search the text as typed.
      cur.push({ text: m[0].replace(/^-/, "").toLowerCase(), neg: m[1] === "-", field: null });
      continue;
    }
    if (m[10] || (!m[5] && !m[6] && !m[7] && m[9]?.toLowerCase() === "or")) { groups.push([]); continue; }
    // A bare drivetrain word means the drivetrain: "awd" mustn't match a rejection reason like "not AWD".
    const bare = m[9] ?? "";
    const field = m[6] ? FIELD_ALIASES[m[6].toLowerCase()] ?? null : DRIVE_WORDS.test(bare) ? "drive" : MATERIAL_WORDS.test(bare) ? "interior" : null;
    // An unknown "name:" prefix stays part of the word (e.g. a time "10:30" or a typo).
    const text = ((m[6] && !field ? `${m[6]}:` : "") + (m[8] ?? m[9] ?? "")).toLowerCase().trim();
    if (text) cur.push({ text, neg: m[5] === "-", field, ...(m[7] ? { whole: true } : {}) });
  }
  return groups.filter((g) => g.length);
}

/** The searchable text of a row, per field, lower-cased. */
export function rowFields(r: PageRow): Record<QueryField, string> {
  const f: Record<QueryField, string> = {
    paint: r.paint, interior: r.interior, trim: r.trim,
    model: `${r.year} ${r.make} ${r.model} ${r.family ?? ""} ${r.newCar ? "new" : "used"}`,
    drive: r.drive, where: r.where, source: r.source, vin: r.vin, reason: `${r.reason} ${r.deal ?? ""}`,
    notes: `${r.seating} ${r.notes.join(" ")} ${r.equipment ?? ""} ${r.standard.join(" ")} ${r.priceNote}`,
  };
  // A page written by an older watcher may lack the newer fields; treat them as empty.
  for (const k of Object.keys(f) as QueryField[]) f[k] = String(f[k] ?? "").toLowerCase();
  return f;
}

/** The row's number for a limit; null when it has none (a non-Sienna has no value score). */
function rowNumber(r: PageRow, key: NumKey): number | null {
  if (key === "days") return Math.floor((Date.now() - Date.parse(r.firstMatched ?? r.firstSeen)) / 86_400_000);
  return r[key] ?? null;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether one term holds for a row (before its "-" is applied). */
function termHolds(t: Term, r: PageRow, f: Record<QueryField, string>, all: string): boolean {
  if (t.limit) {
    const n = rowNumber(r, t.limit.key), v = t.limit.value;
    if (n === null) return false;
    return t.limit.op === "<" ? n < v : t.limit.op === "<=" ? n <= v : t.limit.op === ">" ? n > v : t.limit.op === ">=" ? n >= v : n === v;
  }
  const hay = t.field ? f[t.field] : all;
  return t.whole ? new RegExp(`(^|[^a-z0-9])${escapeRe(t.text)}($|[^a-z0-9])`).test(hay) : hay.includes(t.text);
}

/** Whether a row matches a parsed query (any alternative whose every term holds). */
export function matchesQuery(r: PageRow, query: Term[][]): boolean {
  if (!query.length) return true;
  const f = rowFields(r);
  const all = Object.values(f).join(" | ");
  return query.some((terms) => terms.every((t) => termHolds(t, r, f, all) !== t.neg));
}

const DAY = 86_400_000;
const usd = (n: number): string => `$${Math.round(n).toLocaleString("en-US")}`;
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ago = (iso: string): string => {
  const h = (Date.now() - Date.parse(iso)) / 3_600_000;
  return h < 1 ? "just now" : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} d ago`;
};

// The page sets window.INVENTORY before this script; the tests import the search functions without it.
const data: PageData = typeof window !== "undefined" && window.INVENTORY ? window.INVENTORY : { generated: "", lastRun: "", rows: [] };
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

type SortKey = "value" | "price" | "miles" | "newest" | "year" | "drop" | "market";
interface Filters { q: string; family: string; scope: "matches" | "new" | "all" | "rejected"; showGone: boolean; sort: SortKey }
const STORE_KEY = "car-inventory-filters";
/** Filters in the page address (#q=…&family=…), so a link opens the same view. */
export function filtersFromHash(hash: string): Partial<Filters> {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const out: Partial<Filters> = {};
  if (p.has("q")) out.q = p.get("q")!;
  if (p.has("family")) out.family = p.get("family")!;
  const scope = p.get("scope"), sort = p.get("sort");
  if (scope && ["matches", "new", "all", "rejected"].includes(scope)) out.scope = scope as Filters["scope"];
  if (sort && sort in sorters) out.sort = sort as SortKey;
  if (p.has("gone")) out.showGone = p.get("gone") === "1";
  return out;
}
export const filtersToHash = (f: Filters): string =>
  `#${new URLSearchParams({ q: f.q, family: f.family, scope: f.scope, sort: f.sort, gone: f.showGone ? "1" : "0" })}`;

// Defaults, then the last view saved in this browser, then a shared link's address (which wins).
const filters: Filters = { q: "", family: "sienna", scope: "matches", showGone: false, sort: "value",
  ...(JSON.parse((typeof localStorage !== "undefined" && localStorage.getItem(STORE_KEY)) || "{}") as Partial<Filters>) };

/** Total drop from the highest recorded price to the current one. */
const dropOf = (r: PageRow): number => Math.max(0, Math.max(...r.prices.map((p) => p.allIn)) - r.allIn);
const isNew = (r: PageRow): boolean => r.firstMatched !== null && Date.now() - Date.parse(r.firstMatched) < DAY;

const sorters: Record<SortKey, (a: PageRow, b: PageRow) => number> = {
  value: (a, b) => (a.value ?? a.allIn + 1e7) - (b.value ?? b.allIn + 1e7),
  price: (a, b) => a.allIn - b.allIn,
  miles: (a, b) => a.miles - b.miles,
  newest: (a, b) => Date.parse(b.firstMatched ?? b.firstSeen) - Date.parse(a.firstMatched ?? a.firstSeen),
  year: (a, b) => b.year - a.year || a.allIn - b.allIn,
  drop: (a, b) => dropOf(b) - dropOf(a),
  market: (a, b) => (b.belowMarket ?? -1e9) - (a.belowMarket ?? -1e9),
};

const familyOk = (r: PageRow): boolean =>
  filters.family === "all" || r.family === filters.family || (filters.family === "other" && r.family === null);
// "Matches" are the used cars the criteria pass; "new" (shown as "For comparison") lists new cars
// and comparison-only models (RAV4), whatever their verdict; "rejected" leaves the comparison rows out.
const scopeOk = (r: PageRow): boolean =>
  filters.scope === "matches" ? r.ok && !r.newCar : filters.scope === "new" ? (r.compare ?? r.newCar)
    : filters.scope === "rejected" ? !r.ok && !r.compare : true;

function visible(): PageRow[] {
  const query = parseQuery(filters.q);
  return data.rows
    .filter((r) => familyOk(r) && scopeOk(r) && (filters.showGone || r.status !== "gone") && matchesQuery(r, query))
    .sort(sorters[filters.sort]);
}

/** Rows the search matches with every other filter cleared (model, listing kind, gone). */
const searchOnlyCount = (): number => { const query = parseQuery(filters.q); return data.rows.filter((r) => matchesQuery(r, query)).length; };

function badges(r: PageRow): string {
  const b: string[] = [];
  if (r.rank) b.push(`<span class="b rank">#${r.rank}</span>`);
  if (r.newCar) b.push(`<span class="b rank" title="Unsold new car: for comparison, not ranked">new car</span>`);
  if (isNew(r)) b.push(`<span class="b new" title="Matched the criteria for the first time in the last day">🆕</span>`);
  if (r.deal) b.push(`<span class="b ${/great|good/i.test(r.deal) ? "new" : "rej"}">${esc(r.deal)}</span>`);
  const d = dropOf(r);
  if (d >= 500) b.push(`<span class="b drop">−${usd(d)}</span>`);
  if (r.status === "missing") b.push(`<span class="b warn" title="Not in the last search results; marked gone after 3 misses">missing</span>`);
  if (r.status === "gone") {
    b.push(r.untracked ? `<span class="b gone" title="No search covers it any more; not counted as sold">no longer searched</span>`
      : `<span class="b gone">gone ${r.goneAt ? ago(r.goneAt) : ""}</span>`);
  }
  if (r.pending) b.push(`<span class="b warn">purchase pending</span>`);
  if (!r.ok) b.push(`<span class="b rej">${esc(r.reason)}</span>`);
  return b.join("");
}

/** Price history as a compact line: $34,589 → $33,900 → $33,500. */
const history = (r: PageRow): string =>
  r.prices.length > 1 ? `<div class="hist">${r.prices.map((p) => `<span title="${esc(p.t.slice(0, 16).replace("T", " "))}">${usd(p.allIn)}</span>`).join(" → ")}</div>` : "";

function card(r: PageRow): string {
  const img = r.img ? `<img loading="lazy" src="${esc(r.img)}" alt="" onerror="this.remove()">` : `<div class="noimg">no photo</div>`;
  return `<article class="card${r.status === "gone" ? " is-gone" : ""}">
  <a class="ph" href="${esc(r.url)}" target="_blank" rel="noopener">${img}</a>
  <div class="body">
    <div class="badges">${badges(r)}</div>
    <a class="title" href="${esc(r.url)}" target="_blank" rel="noopener">${r.year} ${esc(r.make)} ${esc(r.model)} ${esc(r.trim || "trim unknown")}</a>
    <div class="price"><b>${usd(r.allIn)}</b> all-in${r.value !== null ? ` <span class="val">value ${usd(r.value)}</span>` : ""}</div>
    ${r.valueNote ? `<div class="meta">${esc(r.valueNote)}</div>` : ""}
    ${history(r)}
    <div class="meta">${[`${r.miles.toLocaleString("en-US")} mi`, r.drive, r.paint, r.seating].filter(Boolean).map(esc).join(" · ")}</div>
    ${r.interior ? `<div class="meta">Interior: ${esc(r.interior)}</div>` : ""}
    <div class="meta">${esc(r.where)}</div>
    ${r.notes.length ? `<div class="notes">${r.notes.map(esc).join(" · ")}</div>` : ""}
    ${r.equipment ? `<div class="meta">${esc(r.equipment)}</div>` : ""}
    ${r.standard.length ? `<details class="meta"><summary>Standard on a ${r.year} ${esc(r.trim)}</summary>${r.standard.map(esc).join(" · ")}</details>` : ""}
    <div class="foot">first seen ${ago(r.firstMatched ?? r.firstSeen)} · <code>${r.vin}</code></div>
  </div>
</article>`;
}

function render(): void {
  localStorage.setItem(STORE_KEY, JSON.stringify(filters));
  window.history.replaceState(null, "", filtersToHash(filters)); // "history" here is the price-history helper
  const rows = visible();
  const wide = filters.q.trim() ? searchOnlyCount() : rows.length;
  // Say when the model / listing filters hide search hits, with a one-tap way to see them all.
  $("count").innerHTML = `${rows.length} shown of ${data.rows.length} tracked`
    + (wide > rows.length ? ` · <button id="widen" type="button">${wide} match the search in all models and listings</button>` : "");
  $("widen")?.addEventListener("click", () => {
    Object.assign(filters, { family: "all", scope: "all", showGone: true });
    $<HTMLSelectElement>("family").value = "all"; $<HTMLSelectElement>("scope").value = "all"; $<HTMLInputElement>("gone").checked = true;
    render();
  });
  $("list").innerHTML = rows.map(card).join("") || `<p class="empty">Nothing matches these filters.</p>`;
}

/** Put the filter values into the controls (after a load or an address change). */
function syncControls(): void {
  const fam = $<HTMLSelectElement>("family");
  const fams = Array.from(fam.options, (o) => o.value);
  filters.family = fams.includes(filters.family) ? filters.family : "all";
  $<HTMLInputElement>("q").value = filters.q; fam.value = filters.family; $<HTMLSelectElement>("scope").value = filters.scope;
  $<HTMLSelectElement>("sort").value = filters.sort; $<HTMLInputElement>("gone").checked = filters.showGone;
}

function bind(): void {
  const q = $<HTMLInputElement>("q"), fam = $<HTMLSelectElement>("family"), scope = $<HTMLSelectElement>("scope");
  const sort = $<HTMLSelectElement>("sort"), gone = $<HTMLInputElement>("gone");
  const fams = [...new Set(data.rows.map((r) => r.family ?? "other"))].sort();
  fam.innerHTML = `<option value="all">All models</option>${fams.map((f) => `<option value="${f}">${f}</option>`).join("")}`;
  Object.assign(filters, filtersFromHash(location.hash));
  syncControls();
  q.addEventListener("input", () => { filters.q = q.value; render(); });
  fam.addEventListener("change", () => { filters.family = fam.value; render(); });
  scope.addEventListener("change", () => { filters.scope = scope.value as Filters["scope"]; render(); });
  sort.addEventListener("change", () => { filters.sort = sort.value as SortKey; render(); });
  gone.addEventListener("change", () => { filters.showGone = gone.checked; render(); });
  // A link opened while the page is already showing changes only the address after "#".
  window.addEventListener("hashchange", () => { Object.assign(filters, filtersFromHash(location.hash)); syncControls(); render(); });
  $("updated").textContent = `Last search ${ago(data.lastRun)} (${new Date(data.lastRun).toLocaleString()})`;
}

if (typeof document !== "undefined" && data.rows.length) { bind(); render(); }
