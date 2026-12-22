import { PRODUCT_NAME } from "./config.js";
import { normalizeUrl } from "./url-key.js";
import { isValid, label } from "./categories.js";
import { categorizeUrlOnly } from "./categorize.js";
import { fixUrl } from "./csv.js";
import { sheetCategory } from "./merge.js";
import { upgradeRecord, after } from "./records.js";
import { joinRecords, normalizeState } from "./sync-merge.js";

// The library as the cells of one Google Sheet, and back.
//
// Tab "Library", one row per saved page, made to be read on a phone:
//   Site | Link | Category | Visits | Saved | Sync data
// The first five are for people. "Sync data" is one cell of JSON holding the page exactly
// (per-device counts, edit stamps); nobody needs to understand it, and it may be hidden.
// Tab "Sync", one row per deleted page: Link | Deleted | Sync data.
//
// People will sort, move, edit and delete things in a sheet. Reading is built so that
// none of that can lose a page:
//   - a page is known by its link, never by its row number or position;
//   - the machine cell is found by what it holds, the other columns by their heading;
//   - a row that is gone is simply not read. Only the Sync tab deletes.
// Write with valueInputOption RAW, so "0042" or "=x" stays the text it is.

export const LIBRARY_TAB = "Library";
export const SYNC_TAB = "Sync";
export const LIBRARY_HEADER = ["Site", "Link", "Category", "Visits", "Saved", "Sync data"];
export const SYNC_HEADER = ["Link", "Deleted", "Sync data"];
export const HUMAN_COLUMNS = 5;
export const FORMAT = 1;
export const sheetTitle = () => `${PRODUCT_NAME} library`;

const MAX_NAME = 300;
// The most text one sheet cell holds. A page with a cell longer than this is not written
// to the sheet at all (it stays on the computer that has it); whatever fits is read back.
export const MAX_CELL = 50000;
const MAX_TS = 8.64e15;
const DAY = 86400000;
const okTs = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_TS;
const text = (c) => (c === null || c === undefined ? "" : String(c)).trim();
const day = (t) => (okTs(t) ? new Date(t).toISOString().slice(0, 10) : "");
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---- writing ----

const pack = (r) => ({
  v: FORMAT, k: r.key, u: r.url, n: r.name, c: r.category, s: r.subcategory, cs: r.categorySource,
  vb: r.visitsBy, sa: r.savedAt, lv: r.lastVisitedAt, ua: r.updatedAt, ea: r.editedAt, ne: r.nameEditedAt, ce: r.categoryEditedAt,
});

// state: { records, tombstones }. Returns the full cell values of both tabs, header first.
//   order: keys in the order the sheet has them now (fromSheet returns it). Pages in it keep
//   that order, so a sheet the user sorted stays sorted; pages new to the sheet go on top.
//   Without it: newest saved first.
export function toSheet(state, { order } = {}) {
  const { records, tombstones } = normalizeState(state);
  const place = new Map((order || []).map((k, i) => [k, i]));
  const newestFirst = (a, b) => cmp(b.savedAt, a.savedAt) || cmp(a.key, b.key);
  const rows = [...records].sort((a, b) => {
    const [pa, pb] = [place.get(a.key), place.get(b.key)];
    if (pa === undefined || pb === undefined) return pa === pb ? newestFirst(a, b) : pa === undefined ? -1 : 1;
    return pa - pb;
  });
  const fits = (row) => row.every((c) => String(c).length <= MAX_CELL);
  return {
    library: [
      [...LIBRARY_HEADER],
      ...rows.map((r) => [r.name, r.url, label(r.category, r.subcategory), r.visits, day(r.savedAt), JSON.stringify(pack(r))]).filter(fits),
    ],
    sync: [
      [...SYNC_HEADER],
      ...[...tombstones].sort((a, b) => cmp(b.deletedAt, a.deletedAt) || cmp(a.key, b.key)).map((t) => [
        t.record?.url || t.key,
        okTs(t.deletedAt) ? new Date(t.deletedAt).toISOString() : "",
        JSON.stringify({ v: FORMAT, k: t.key, d: t.deletedAt, r: t.record ? pack(t.record) : null }),
      ]).filter(fits),
    ],
  };
}

// True when the cells read from a tab are already what toSheet would write there
// (the API drops trailing empty cells and rows, and may hand numbers back as text).
export function sameCells(read, wanted) {
  const tidy = (rows) => {
    const out = (rows || []).map((r) => { const c = (r || []).map((x) => (x === null || x === undefined ? "" : String(x))); while (c.length && c.at(-1) === "") c.pop(); return c; });
    while (out.length && !out.at(-1).length) out.pop();
    return out;
  };
  return Array.isArray(read) && JSON.stringify(tidy(read)) === JSON.stringify(tidy(wanted));
}

// ---- reading ----

function parse(cell) {
  const s = text(cell);
  if (!s.startsWith("{")) return null;
  try {
    const o = JSON.parse(s);
    return o && typeof o === "object" && !Array.isArray(o) && typeof o.k === "string" ? o : null;
  } catch {
    return null;
  }
}

// A record from its machine cell, or null when the cell cannot be trusted to name a page.
// Damaged numbers are repaired rather than believed.
function unpack(o, now) {
  if (!o || typeof o.u !== "string") return null;
  const key = normalizeUrl(o.u);
  if (!key) return null;
  const savedAt = okTs(o.sa) ? o.sa : okTs(o.lv) ? o.lv : now;
  let [category, subcategory, categorySource, categoryEditedAt] = [o.c, o.s, ["rules", "ai", "user"].includes(o.cs) ? o.cs : "rules", o.ce];
  if (!isValid(category, subcategory)) {
    ({ category, subcategory } = categorizeUrlOnly(o.u));
    [categorySource, categoryEditedAt] = ["rules", 0];
  }
  const r = upgradeRecord({
    key,
    url: o.u,
    name: typeof o.n === "string" && o.n.trim() ? o.n.slice(0, MAX_NAME) : new URL(key).host,
    category, subcategory, categorySource,
    visits: 0,
    visitsBy: o.vb,
    savedAt,
    lastVisitedAt: okTs(o.lv) ? o.lv : savedAt,
    updatedAt: okTs(o.ua) ? o.ua : savedAt,
    editedAt: o.ea, nameEditedAt: o.ne, categoryEditedAt,
  });
  // the canonical field order, so a record read back equals the one written
  return joinRecords(r, r);
}

const HEADINGS = { site: ["site", "name", "title"], link: ["link", "url"], category: ["category"], visits: ["visits"], saved: ["saved", "saved_at"] };
const DEFAULT_COLUMNS = { site: 0, link: 1, category: 2, visits: 3, saved: 4 };
const heading = (c) => text(c).toLowerCase().replace(/[\s-]+/g, "_");

// The header row is wherever a row says both "Site" and "Link" (a sort can move it).
function findHeader(rows) {
  for (let i = 0; i < rows.length; i++) {
    const map = {};
    (rows[i] || []).forEach((c, at) => {
      const h = heading(c);
      for (const [field, names] of Object.entries(HEADINGS)) if (!(field in map) && names.includes(h)) map[field] = at;
    });
    if ("link" in map && "site" in map) return { at: i, map };
  }
  return { at: -1, map: DEFAULT_COLUMNS };
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// The Saved cell shows a day, not a moment. The end of that day is used, so that against a
// copy that knows the exact moment, "earliest wins" keeps the exact one.
function savedFromCell(cell, now) {
  const m = ISO_DAY.exec(text(cell));
  const t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) + DAY - 1 : NaN;
  return okTs(t) ? Math.min(t, now) : now;
}

// A row with a link but no machine data: typed or pasted by a person, or a row whose
// machine cell was cleared. It is taken as a page saved now. The name and category in it
// are the user's, stamped 1: they beat an automatic value and lose to any dated edit.
// It carries no visits of its own, so a cleared row can never inflate a count.
function adopt(link, cells, at, now, deletedAt) {
  const url = fixUrl(link);
  const key = normalizeUrl(url);
  const site = text(cells[at.site]).slice(0, MAX_NAME);
  const cat = sheetCategory(text(cells[at.category]));
  const said = isValid(cat.category, cat.subcategory);
  const { category, subcategory } = said ? cat : categorizeUrlOnly(url);
  const savedAt = savedFromCell(cells[at.saved], now);
  const r = upgradeRecord({
    key, url,
    name: site || new URL(key).host,
    category, subcategory,
    categorySource: said ? "user" : "rules",
    visits: 0,
    visitsBy: {},
    savedAt, lastVisitedAt: savedAt, updatedAt: now,
    editedAt: after(now, deletedAt),
    nameEditedAt: site ? 1 : 0,
    categoryEditedAt: said ? 1 : 0,
  });
  return joinRecords(r, r);
}

// values: { library, sync }, the rows of the two tabs as the Sheets API returns them
// (either may be missing or empty). Returns
//   records, tombstones   what the sheet says, ready for merge(); never a delete by absence
//   order                 the keys in the order the rows are in now
//   handEdits             Site or Category cells a person changed, adopted as their edits
//   adopted               rows with a link but no usable machine data, taken in as saves
//   skipped               rows with something in them but no link that can be saved
export function fromSheet(values, now) {
  const tombstones = new Map();
  for (const row of values?.sync || []) {
    const o = (row || []).map(parse).find((x) => x && okTs(x.d) && x.d > 0);
    if (!o) continue; // a heading, a blank row, or a row someone cleared: it deletes nothing
    const key = normalizeUrl(o.k);
    if (!key) continue;
    const record = unpack(o.r, now);
    const t = tombstones.get(key);
    const kept = record?.key === key ? record : null;
    tombstones.set(key, {
      key,
      deletedAt: Math.max(o.d, t?.deletedAt ?? 0),
      record: kept && t?.record ? joinRecords(kept, t.record) : kept || t?.record || null,
    });
  }

  const rows = values?.library || [];
  const header = findHeader(rows);
  const at = header.map;
  const pages = new Map();
  const order = [];
  let handEdits = 0;
  let adopted = 0;
  let skipped = 0;
  const add = (r) => {
    if (!pages.has(r.key)) order.push(r.key);
    pages.set(r.key, pages.has(r.key) ? joinRecords(pages.get(r.key), r) : r);
  };
  rows.forEach((row, i) => {
    if (i === header.at) return;
    const cells = row || [];
    if (!cells.some((c) => text(c))) return;
    const link = text(cells[at.link]);
    const linkKey = normalizeUrl(fixUrl(link));
    const known = cells.map((c) => unpack(parse(c), now)).find(Boolean) || null;
    if (!known || (linkKey && linkKey !== known.key)) {
      // No machine data, or the link was changed to another page. The page the machine data
      // was for is not deleted by this: it is still on every computer that has it.
      if (!linkKey) { skipped++; return; }
      adopted++;
      add(adopt(link, cells, at, now, tombstones.get(linkKey)?.deletedAt ?? 0));
      return;
    }
    // A Site or Category cell that no longer says what the machine cell says was changed
    // by a person after the extension last wrote the row: that is their edit. It is
    // stamped one later than the value it replaced, not with this computer's clock, so
    // reading the same row twice, or on two computers, gives the same answer, and a
    // rename made on a computer since then is not undone by an old cell.
    const r = { ...known };
    const site = text(cells[at.site]).slice(0, MAX_NAME);
    if (site && site !== text(r.name)) {
      r.name = site;
      r.nameEditedAt += 1;
      handEdits++;
    }
    const cat = sheetCategory(text(cells[at.category]));
    if (isValid(cat.category, cat.subcategory) && (cat.category !== r.category || cat.subcategory !== r.subcategory)) {
      r.category = cat.category;
      r.subcategory = cat.subcategory;
      r.categorySource = "user";
      r.categoryEditedAt += 1;
      handEdits++;
    }
    r.editedAt = Math.max(r.editedAt, r.nameEditedAt, r.categoryEditedAt);
    add(r);
  });
  const records = [...pages.values()].sort((a, b) => cmp(a.key, b.key));
  return { records, tombstones: [...tombstones.values()].sort((a, b) => cmp(a.key, b.key)), order, handEdits, adopted, skipped };
}
