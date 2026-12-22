import { upgradeRecord, sumVisits } from "./records.js";

// Merging two copies of the library (this computer's and the sheet's, or two computers').
//
// A copy is { records, tombstones }. Every page is in exactly one of the two lists: live in
// `records`, or deleted in `tombstones` as { key, deletedAt, record }. A tombstone keeps
// the page as it last was, so no visit or date is lost if the page comes back.
//
// merge() only ever takes the larger of two values, field by field, which is what makes
// it safe to run in any order, any number of times: merge(a, b) equals merge(b, a),
// grouping does not matter, and merging something in twice changes nothing.
//   name                    the later edit wins (nameEditedAt)
//   category                one the user chose beats an automatic one; then the later edit
//   visits                  one counter per device, the larger of each; shown total = sum
//   savedAt                 earliest
//   lastVisitedAt, editedAt latest
//   deleted or not          deleted only if the delete is later than the last save or edit
// A page that is on one side and not the other is always kept: absence is never a delete.

export const TOMBSTONE_DAYS = 90;
export const TOMBSTONE_MS = TOMBSTONE_DAYS * 86400000;

const RANK = { user: 2, ai: 1 };
const rank = (source) => RANK[source] || 0;
const str = (v) => (typeof v === "string" ? v : "");
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Compares two lists of sort keys, first difference decides.
function order(a, b) {
  for (let i = 0; i < a.length; i++) { const c = cmp(a[i], b[i]); if (c) return c; }
  return 0;
}
const pickNum = (a, b, choose) => (num(a) === null ? num(b) : num(b) === null ? a : choose(a, b));

const nameKey = (r) => [r.nameEditedAt, str(r.name)];
const categoryKey = (r) => [rank(r.categorySource), r.categoryEditedAt, str(r.category), str(r.subcategory), str(r.categorySource)];
// Two links for one page differ only in tracking leftovers: keep the plainer one.
const urlKey = (r) => [str(r.url).length, str(r.url)];

// One page from two copies of it. Either may be of an older shape.
export function joinRecords(x, y) {
  const a = upgradeRecord(x);
  const b = upgradeRecord(y);
  const name = order(nameKey(a), nameKey(b)) >= 0 ? a : b;
  const cat = order(categoryKey(a), categoryKey(b)) >= 0 ? a : b;
  const url = order(urlKey(a), urlKey(b)) <= 0 ? a : b;
  const visitsBy = {};
  for (const id of [...new Set([...Object.keys(a.visitsBy), ...Object.keys(b.visitsBy)])].sort()) {
    visitsBy[id] = Math.max(a.visitsBy[id] || 0, b.visitsBy[id] || 0);
  }
  return {
    key: a.key,
    url: url.url,
    name: name.name,
    category: cat.category,
    subcategory: cat.subcategory,
    categorySource: cat.categorySource,
    visits: sumVisits(visitsBy),
    visitsBy,
    savedAt: pickNum(a.savedAt, b.savedAt, Math.min),
    lastVisitedAt: pickNum(a.lastVisitedAt, b.lastVisitedAt, Math.max),
    updatedAt: pickNum(a.updatedAt, b.updatedAt, Math.max),
    editedAt: Math.max(a.editedAt, b.editedAt),
    nameEditedAt: Math.max(a.nameEditedAt, b.nameEditedAt),
    categoryEditedAt: Math.max(a.categoryEditedAt, b.categoryEditedAt),
  };
}

const byKey = (a, b) => cmp(a.key, b.key);

export function merge(local, remote) {
  const pages = new Map(); // key -> { record, deletedAt }
  const see = (key, record, deletedAt) => {
    if (typeof key !== "string" || !key) return;
    const p = pages.get(key) || { record: null, deletedAt: 0 };
    if (record) p.record = p.record ? joinRecords(p.record, record) : joinRecords(record, record);
    if (num(deletedAt) !== null && deletedAt > p.deletedAt) p.deletedAt = deletedAt;
    pages.set(key, p);
  };
  for (const side of [local, remote]) {
    for (const r of side?.records || []) if (r) see(r.key, r, 0);
    for (const t of side?.tombstones || []) if (t) see(t.key, t.record?.key === t.key ? t.record : null, t.deletedAt);
  }
  const records = [];
  const tombstones = [];
  for (const [key, p] of pages) {
    // A save or edit at or after the delete keeps the page: when in doubt, keep.
    if (p.record && p.record.editedAt >= p.deletedAt) records.push(p.record);
    else if (p.deletedAt > 0) tombstones.push({ key, deletedAt: p.deletedAt, record: p.record });
  }
  return { records: records.sort(byKey), tombstones: tombstones.sort(byKey) };
}

// The same copy in its one canonical form: sorted, every record of today's shape.
export const normalizeState = (state) => merge(state, null);

// The newest delete any of the given copies knows of (0 when there is none).
export function newestDelete(...states) {
  let newest = 0;
  for (const s of states) for (const t of s?.tombstones || []) if (num(t?.deletedAt) !== null && t.deletedAt > newest) newest = t.deletedAt;
  return newest;
}

// Tombstones are kept 90 days, long enough for every device to hear of the delete.
// Dropping one can only ever bring a page back, never remove one.
//   ref: the time the 90 days are counted back from. Pass newestDelete() of the copies
//   being merged, not this computer's clock: every computer then drops the same
//   tombstones, even one whose clock is years wrong.
export function expireTombstones(state, ref) {
  return {
    records: state.records,
    tombstones: state.tombstones.filter((t) => t.deletedAt >= ref - TOMBSTONE_MS),
  };
}
