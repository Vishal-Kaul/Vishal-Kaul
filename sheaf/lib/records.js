import { normalizeUrl } from "./url-key.js";
import { isValid } from "./categories.js";

// Visits are counted per device and added up, so two computers never overwrite each
// other's count. BASE holds the visits that belong to no one device: those counted
// before per-device counting existed, and those that arrive in an imported file.
export const BASE = "base";
const MAX_TS = 8.64e15;

const count = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
const stamp = (n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_TS ? n : null);
export const sumVisits = (by) => Object.values(by).reduce((a, n) => a + n, 0);
// A time for something the user does now that must count as later than `prev`,
// even when this computer's clock runs behind the one that wrote `prev`.
export const after = (now, prev = 0) => Math.max(now, (prev || 0) + 1);

export function newRecord({ url, name, category, subcategory, categorySource }, now, deviceId = BASE) {
  return {
    key: normalizeUrl(url),
    url,
    name,
    category,
    subcategory,
    categorySource,
    visits: 1,
    visitsBy: { [deviceId]: 1 },
    savedAt: now,
    lastVisitedAt: now,
    updatedAt: now,
    // editedAt: the last time the user saved, renamed or re-filed this page. A visit never
    // moves it. nameEditedAt / categoryEditedAt are 0 until the user changes that field.
    editedAt: now,
    nameEditedAt: 0,
    categoryEditedAt: 0,
  };
}

// Brings a record of any earlier shape to today's, losing nothing. Safe to run on a
// record that is already current: it comes back unchanged.
export function upgradeRecord(rec) {
  const visitsBy = {};
  if (rec.visitsBy && typeof rec.visitsBy === "object" && !Array.isArray(rec.visitsBy)) {
    for (const id of Object.keys(rec.visitsBy).sort()) if (count(rec.visitsBy[id])) visitsBy[id] = rec.visitsBy[id];
  }
  const sum = sumVisits(visitsBy);
  const shown = count(Math.floor(Number(rec.visits)));
  if (shown > sum) visitsBy[BASE] = (visitsBy[BASE] || 0) + shown - sum;
  const nameEditedAt = stamp(rec.nameEditedAt) ?? 0;
  const categoryEditedAt = stamp(rec.categoryEditedAt) ?? 0;
  const editedAt = Math.max(stamp(rec.editedAt) ?? stamp(rec.savedAt) ?? 0, nameEditedAt, categoryEditedAt);
  return { ...rec, visits: Math.max(shown, sum), visitsBy, editedAt, nameEditedAt, categoryEditedAt };
}

export function countVisit(rec, deviceId, now) {
  const r = upgradeRecord(rec);
  const visitsBy = { ...r.visitsBy, [deviceId]: (r.visitsBy[deviceId] || 0) + 1 };
  return { ...r, visitsBy, visits: sumVisits(visitsBy), lastVisitedAt: now, updatedAt: now };
}

export function applyEdit(rec, { name, category, subcategory } = {}, now) {
  const out = { ...upgradeRecord(rec), updatedAt: now };
  if (name !== undefined && name !== rec.name) {
    out.name = name;
    out.nameEditedAt = after(now, out.nameEditedAt);
  }
  const nextCat = category !== undefined ? category : rec.category;
  const nextSub = subcategory !== undefined ? subcategory : rec.subcategory;
  if (category !== undefined || subcategory !== undefined) {
    if (!isValid(nextCat, nextSub)) throw new Error(`Invalid category: ${nextCat} · ${nextSub}`);
    if (nextCat !== rec.category || nextSub !== rec.subcategory) {
      out.categorySource = "user";
      out.categoryEditedAt = after(now, out.categoryEditedAt);
    }
    out.category = nextCat;
    out.subcategory = nextSub;
  }
  out.editedAt = Math.max(out.editedAt, out.nameEditedAt, out.categoryEditedAt);
  return out;
}

// Brings back a page that was deleted at `deletedAt`: the return is a user action,
// stamped later than the delete so it wins on every device.
export function revive(rec, deletedAt, now) {
  const r = upgradeRecord(rec);
  return { ...r, editedAt: Math.max(r.editedAt, after(now, deletedAt)), updatedAt: now };
}
