import { normalizeUrl } from "./url-key.js";
import { MAIN, SUBS, DEFAULT_SUB, isValid } from "./categories.js";
import { categorizeUrlOnly } from "./categorize.js";
import { parseCsv, detectUrlColumn, fixUrl } from "./csv.js";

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
  return {
    key, url, name, category, subcategory, categorySource, visits, savedAt,
    lastVisitedAt: ts(raw.lastVisitedAt, savedAt),
    updatedAt: ts(raw.updatedAt, now),
  };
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
  url: ["url", "link"],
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

// Accepts "Product" + "Design tool", any letter case, or one cell holding "Product · Design tool".
function sheetCategory(category, subcategory) {
  let main = String(category ?? "").trim();
  let sub = String(subcategory ?? "").trim();
  if (!sub && main.includes("·")) [main, sub] = main.split("·").map((p) => p.trim());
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
  return "url" in map ? map : null;
}

export function readCsv(text, now = Date.now()) {
  const rows = parseCsv(text);
  if (!rows.length) return { records: [], skipped: 0 };
  let map = mapHeader(rows[0]);
  let body = rows.slice(1);
  if (!map) {
    // No recognisable header: take the column that holds the links, and a name column if one is labelled.
    const col = detectUrlColumn(rows);
    if (col < 0) return { records: [], skipped: rows.length };
    map = { url: col };
    const nameCol = rows[0].findIndex((c, i) => i !== col && COLUMNS.name.includes(headerKey(c)));
    if (nameCol >= 0) map.name = nameCol;
    if (normalizeUrl(fixUrl(rows[0][col]))) body = rows;
  }
  const records = [];
  let skipped = 0;
  for (const row of body) {
    const at = (field) => (field in map ? row[map[field]] : undefined);
    const r = normalizeIncoming({
      url: fixUrl(at("url")),
      name: unguard(at("name")),
      ...sheetCategory(at("category"), at("subcategory")),
      visits: at("visits"),
      categorySource: String(at("categorySource") ?? "").trim().toLowerCase(),
      savedAt: isoDate(at("savedAt")),
      lastVisitedAt: isoDate(at("lastVisitedAt")),
      updatedAt: isoDate(at("updatedAt")),
    }, now);
    if (r) records.push(r);
    else if (row.some((c) => c.trim())) skipped++;
  }
  return { records, skipped };
}

// A file is JSON when it is named .json or starts like JSON; everything else is a spreadsheet.
export function readImport(text, fileName = "", now = Date.now()) {
  const head = String(text).replace(/^\uFEFF/, "").trimStart();
  const json = /\.json$/i.test(fileName) || head.startsWith("{") || head.startsWith("[");
  return json ? readJson(text, now) : readCsv(text, now);
}

export const recordsFromJson = (text, now) => readJson(text, now).records;
export const recordsFromCsv = (text, now) => readCsv(text, now).records;

const FIELDS = ["visits", "savedAt", "lastVisitedAt", "category", "subcategory", "categorySource"];

function mergeOne(cur, inc, now) {
  const next = { ...cur };
  next.visits = Math.max(cur.visits, inc.visits);
  next.savedAt = Math.min(cur.savedAt, inc.savedAt);
  // A date equal to the import time was filled in because the file had none: not news.
  if (inc.lastVisitedAt !== now) next.lastVisitedAt = Math.max(cur.lastVisitedAt, inc.lastVisitedAt);
  if (inc.categorySource === "user" && cur.categorySource !== "user") {
    next.category = inc.category;
    next.subcategory = inc.subcategory;
    next.categorySource = "user";
  }
  if (FIELDS.some((f) => next[f] !== cur[f])) next.updatedAt = now;
  return { next, changed: next.updatedAt !== cur.updatedAt };
}

export function mergeImport(existing, incoming, now) {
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
    const { next, changed } = mergeOne(cur, inc, now);
    map.set(inc.key, next);
    if (changed && !touchedNew.has(inc.key)) touchedOld.add(inc.key);
  }
  return { records: [...map.values()], added: touchedNew.size, updated: touchedOld.size };
}
