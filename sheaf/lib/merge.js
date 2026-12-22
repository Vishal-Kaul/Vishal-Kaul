import { normalizeUrl } from "./url-key.js";
import { MAIN, SUBS, DEFAULT_SUB, isValid } from "./categories.js";
import { categorizeUrlOnly } from "./categorize.js";
import { parseCsv, detectUrlColumn, fixUrl } from "./csv.js";
import { upgradeRecord, sumVisits, after, BASE } from "./records.js";

const MAX_TS = 8.64e15;
const MAX_NAME = 300;
const MAX_URL = 2048;
const SOURCES = ["rules", "ai", "user"];
const okTs = (n) => Number.isFinite(n) && Math.abs(n) <= MAX_TS;

function ts(v, fallback) {
  if (typeof v === "number" && okTs(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = /^\d+$/.test(v.trim()) ? Number(v) : Date.parse(v);
    if (okTs(n)) return n;
  }
  return okTs(fallback) ? fallback : Date.now();
}

// Turns a loosely-shaped incoming object into a full record, or null if its URL can't be saved.
export function normalizeIncoming(raw, now) {
  const url = typeof raw?.url === "string" ? raw.url.trim() : "";
  if (url.length > MAX_URL) return null;
  const key = normalizeUrl(url);
  if (!key) return null;
  let { category, subcategory } = raw;
  let categorySource = SOURCES.includes(raw.categorySource) ? raw.categorySource : "rules";
  if (!isValid(category, subcategory)) {
    ({ category, subcategory } = categorizeUrlOnly(url));
    categorySource = "rules";
  }
  const v = Math.floor(Number(raw.visits));
  const visits = Number.isSafeInteger(v) && v >= 1 ? v : 1;
  const savedAt = ts(raw.savedAt, now);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, MAX_NAME) : new URL(key).host;
  // A file from the future cannot outrank what the user does here from now on.
  const stampOr = (v, fallback) => (typeof v === "number" && okTs(v) && v >= 0 ? Math.min(v, now) : fallback);
  // A backup of today's shape carries per-device counts and edit stamps; older files
  // and spreadsheets do not, and their one count goes into the shared counter.
  return upgradeRecord({
    key, url, name, category, subcategory, categorySource, visits, savedAt,
    lastVisitedAt: ts(raw.lastVisitedAt, savedAt),
    updatedAt: ts(raw.updatedAt, now),
    visitsBy: raw.visitsBy && typeof raw.visitsBy === "object" ? raw.visitsBy : { [BASE]: visits },
    editedAt: stampOr(raw.editedAt, now),
    nameEditedAt: stampOr(raw.nameEditedAt, 0),
    categoryEditedAt: stampOr(raw.categoryEditedAt, 0),
  });
}

// Both readers return { records, skipped }: skipped counts the entries that had
// something in them but no link that can be saved.
export function readJson(text, now = Date.now()) {
  const data = typeof text === "string" ? JSON.parse(text.replace(/^\uFEFF/, "")) : text;
  const list = Array.isArray(data) ? data : data?.records;
  if (!Array.isArray(list)) return { records: [], skipped: 0 };
  const records = list.map((r) => normalizeIncoming(r, now)).filter(Boolean);
  return { records, skipped: list.length - records.length };
}

// Header names a spreadsheet may use for each field, compared in lower case with
// spaces and hyphens as underscores.
const COLUMNS = {
  name: ["name", "site", "title"],
  url: ["url", "link", "website", "address", "href"],
  category: ["category"],
  subcategory: ["subcategory", "sub_category"],
  visits: ["visits"],
  savedAt: ["saved_at", "saved"],
  categorySource: ["category_source"],
  lastVisitedAt: ["last_visited_at"],
  updatedAt: ["updated_at"],
};
const headerKey = (c) => String(c ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;
// 11/12/2026 is November in one country and December in another: only ISO dates are trusted.
const isoDate = (v) => (ISO_DATE.test(String(v ?? "").trim()) ? String(v).trim().replace(" ", "T") : undefined);
// Undo the leading apostrophe the export adds in front of formula-like text.
const unguard = (c) => (typeof c === "string" ? c.replace(/^'(?=[=+\-@])/, "") : c);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// One cell holding both: "Product · Design tool". A phone keyboard has no middle dot on its
// first layer, so a bullet, or a hyphen, dash, slash, bar or ">" with spaces round it, also counts.
const BOTH = /\s*[·•]\s*|\s+[-–—/|>]\s+/;
// Accepts "Product" + "Design tool", any letter case, or one cell holding "Product · Design tool".
export function sheetCategory(category, subcategory) {
  let main = String(category ?? "").trim();
  let sub = String(subcategory ?? "").trim();
  if (!sub && BOTH.test(main)) [main, sub] = main.split(BOTH).map((p) => p.trim());
  main = MAIN.find((m) => same(m, main));
  if (!main) return {};
  return { category: main, subcategory: SUBS[main].find((x) => same(x, sub)) || (sub ? undefined : DEFAULT_SUB[main]) };
}

function mapHeader(row) {
  const map = {};
  row.forEach((c, i) => {
    const k = headerKey(c);
    for (const [field, names] of Object.entries(COLUMNS)) if (!(field in map) && names.includes(k)) map[field] = i;
  });
  return map;
}

export function readCsv(text, now = Date.now()) {
  const rows = parseCsv(text);
  if (!rows.length) return { records: [], skipped: 0 };
  let map = mapHeader(rows[0]);
  let body = rows.slice(1);
  if (!("url" in map)) {
    // No link heading we know: take the column that holds the links. The other
    // headings still count, unless the first row is itself a link and not a header.
    const col = detectUrlColumn(rows);
    if (col < 0) return { records: [], skipped: rows.length };
    if (normalizeUrl(fixUrl(rows[0][col]))) { map = {}; body = rows; }
    for (const f of Object.keys(map)) if (map[f] === col) delete map[f];
    map.url = col;
  }
  const records = [];
  // What the sheet itself says about each page: a name or category typed there is
  // the user's own edit, and is applied to a page that is already saved.
  const edits = new Map();
  let skipped = 0;
  for (const row of body) {
    const at = (field) => (field in map ? row[map[field]] : undefined);
    const cat = sheetCategory(at("category"), at("subcategory"));
    const name = unguard(at("name"));
    const r = normalizeIncoming({
      url: fixUrl(at("url")),
      name,
      ...cat,
      visits: at("visits"),
      categorySource: String(at("categorySource") ?? "").trim().toLowerCase(),
      savedAt: isoDate(at("savedAt")),
      lastVisitedAt: isoDate(at("lastVisitedAt")),
      updatedAt: isoDate(at("updatedAt")),
    }, now);
    if (r) {
      records.push(r);
      const said = isValid(cat.category, cat.subcategory);
      edits.set(r.key, {
        name: typeof name === "string" && name.trim() ? r.name : undefined,
        category: said ? r.category : undefined,
        subcategory: said ? r.subcategory : undefined,
      });
    } else if (row.some((c) => c.trim())) skipped++;
  }
  return { records, skipped, edits };
}

// A file is JSON when it is named .json or starts like JSON; everything else is a spreadsheet.
export function readImport(text, fileName = "", now = Date.now()) {
  const head = String(text).replace(/^\uFEFF/, "").trimStart();
  const json = /\.json$/i.test(fileName) || head.startsWith("{") || head.startsWith("[");
  return json ? readJson(text, now) : readCsv(text, now);
}

export const recordsFromJson = (text, now) => readJson(text, now).records;
export const recordsFromCsv = (text, now) => readCsv(text, now).records;

const FIELDS = ["name", "visits", "savedAt", "lastVisitedAt", "category", "subcategory", "categorySource", "editedAt"];

// `edit` is what a spreadsheet row said in its own words (see readCsv); a backup file has none.
export function mergeOne(current, incoming, now, edit) {
  const cur = upgradeRecord(current);
  const inc = upgradeRecord(incoming);
  const next = { ...cur };
  if (edit?.name && edit.name !== cur.name) {
    next.name = edit.name;
    next.nameEditedAt = after(now, cur.nameEditedAt);
  } else if (inc.nameEditedAt > cur.nameEditedAt) {
    // a backup that holds a later rename than the one here
    next.name = inc.name;
    next.nameEditedAt = inc.nameEditedAt;
  }
  if (edit?.category && (edit.category !== cur.category || edit.subcategory !== cur.subcategory)) {
    next.category = edit.category;
    next.subcategory = edit.subcategory;
    next.categorySource = "user";
    next.categoryEditedAt = after(now, cur.categoryEditedAt);
  } else if (!edit?.category && inc.categorySource === "user" && (cur.categorySource !== "user" || inc.categoryEditedAt > cur.categoryEditedAt)) {
    next.category = inc.category;
    next.subcategory = inc.subcategory;
    next.categorySource = "user";
    next.categoryEditedAt = Math.max(cur.categoryEditedAt, inc.categoryEditedAt);
  }
  // Counters kept per device take the larger of each, so the same backup twice adds nothing.
  // Whatever the file's total still has over that goes into the shared counter.
  const visitsBy = { ...cur.visitsBy };
  for (const [id, n] of Object.entries(inc.visitsBy)) if (id !== BASE) visitsBy[id] = Math.max(visitsBy[id] || 0, n);
  const short = inc.visits - sumVisits(visitsBy);
  if (short > 0) visitsBy[BASE] = (visitsBy[BASE] || 0) + short;
  next.visitsBy = Object.fromEntries(Object.keys(visitsBy).sort().map((id) => [id, visitsBy[id]]));
  next.visits = sumVisits(visitsBy);
  next.savedAt = Math.min(cur.savedAt, inc.savedAt);
  // A date equal to the import time was filled in because the file had none: not news.
  if (inc.lastVisitedAt !== now) next.lastVisitedAt = Math.max(cur.lastVisitedAt, inc.lastVisitedAt);
  next.editedAt = Math.max(cur.editedAt, next.nameEditedAt, next.categoryEditedAt);
  if (FIELDS.some((f) => next[f] !== cur[f])) next.updatedAt = now;
  return { next, changed: next.updatedAt !== cur.updatedAt };
}

// `edits` comes from readImport for a spreadsheet: the names and categories typed in the sheet.
export function mergeImport(existing, incoming, now, edits) {
  const map = new Map(existing.map((r) => [r.key, r]));
  const touchedNew = new Set();
  const touchedOld = new Set();
  for (const inc of incoming) {
    const cur = map.get(inc.key);
    if (!cur) {
      map.set(inc.key, inc);
      touchedNew.add(inc.key);
      continue;
    }
    const { next, changed } = mergeOne(cur, inc, now, edits?.get(inc.key));
    map.set(inc.key, next);
    if (changed && !touchedNew.has(inc.key)) touchedOld.add(inc.key);
  }
  return { records: [...map.values()], added: touchedNew.size, updated: touchedOld.size };
}
