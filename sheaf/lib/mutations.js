import { upgradeRecord, revive, after } from "./records.js";
import { mergeImport, mergeOne } from "./merge.js";
import { merge, expireTombstones, newestDelete } from "./sync-merge.js";

// Every change to the library that is more than one write lives here, so the rules that
// keep sync safe are in one place:
//   - a page leaves the library only with a tombstone, and the tombstone is written first;
//   - a page that comes back is stamped later than its delete, so it wins on every device.

// Equal in content. The order of an object's fields does not count: chrome.storage
// returns them alphabetically, whatever order they were written in.
const ordered = (v) => (Array.isArray(v) ? v.map(ordered) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])])) : v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b) || JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));

// Deletes the pages under `keys`. Returns the tombstones it made.
export async function deletePages(store, keys, now) {
  const wanted = new Set(keys);
  const found = (await store.all()).filter((r) => wanted.has(r.key)).map(upgradeRecord);
  if (!found.length) return [];
  const made = found.map((r) => ({ key: r.key, deletedAt: after(now, r.editedAt), record: r }));
  await store.putTombstones(made);
  try {
    await store.remove(found.map((r) => r.key));
  } catch (e) {
    // The pages are still there: take the tombstones back, or the next sync would finish
    // a delete the user was told did not happen.
    try { await store.removeTombstones(made.map((t) => t.key)); } catch { /* the pages stay either way */ }
    throw e;
  }
  return made;
}

// Undo for a delete. `records` are the pages as the caller last saw them; the copy kept in
// the tombstone is used when there is one. A page saved again since is left alone.
export async function restorePages(store, records, now) {
  const present = new Set((await store.all()).map((r) => r.key));
  const tombs = new Map((await store.tombstones()).map((t) => [t.key, t]));
  const back = [];
  for (const rec of records) {
    if (present.has(rec.key)) continue;
    const gone = tombs.get(rec.key);
    back.push(revive(gone?.record?.key === rec.key ? gone.record : rec, gone?.deletedAt ?? 0, now));
  }
  await store.putMany(back);
  await store.removeTombstones(records.map((r) => r.key));
  return back;
}

// `incoming` is what readImport returned. Importing is the user adding pages: one that was
// deleted here comes back. Returns { added, updated }.
export async function importRecords(store, incoming, now) {
  const existing = await store.all();
  const byKey = new Map(existing.map((r) => [r.key, r]));
  const merged = mergeImport(existing, incoming.records, now, incoming.edits);
  const gone = new Map((await store.tombstones()).map((t) => [t.key, t]));
  const revived = [];
  const out = merged.records.map((r) => {
    const t = byKey.has(r.key) ? null : gone.get(r.key);
    if (!t) return r;
    revived.push(r.key);
    // what the tombstone kept is the page already saved; the file is merged into it as usual
    return revive(t.record?.key === r.key ? mergeOne(t.record, r, now, incoming.edits?.get(r.key)).next : r, t.deletedAt, now);
  });
  await store.putMany(out.filter((r) => !same(byKey.get(r.key), r)));
  await store.removeTombstones(revived);
  return { added: merged.added, updated: merged.updated };
}

const stateOf = async (store) => ({ records: await store.all(), tombstones: await store.tombstones() });

const DAY = 86400000;
// True when the page here comes from a save the deleting computer had not seen (its own
// copy of the page was saved at another moment) and that save is not clearly older than
// the delete. Clocks on two computers can disagree by hours, so "later" cannot be trusted
// to the second: within a day, a page the user saved is kept.
const savedUnseen = (mine, tomb) =>
  typeof mine.savedAt === "number" && tomb.record?.savedAt !== mine.savedAt && mine.savedAt >= tomb.deletedAt - DAY;

// Folds another copy of the library (what was read from the sheet) into this one and
// returns the result, which is also what should be written back. Reads and writes the
// store without waiting on anything else, so run it inside the service worker's queue.
//   confirm(summary): optional; return false to stop before anything is written.
// Returns { state, added, removed, revived, changed, applied }.
export async function applyRemote(store, remote, now, { confirm } = {}) {
  const local = await stateOf(store);
  const theirs = { records: remote?.records || [], tombstones: remote?.tombstones || [] };
  const ref = newestDelete(local, theirs);
  const state = merge(expireTombstones(local, ref), expireTombstones(theirs, ref));
  const hadPage = new Map(local.records.map((r) => [r.key, r]));
  const hadTomb = new Map(local.tombstones.map((t) => [t.key, t]));
  // A delete from elsewhere does not take a page that was saved here unseen by it: the
  // page comes back as the user's later act, which then wins on every computer.
  const theirTomb = new Map(theirs.tombstones.map((t) => [t.key, t]));
  const kept = state.tombstones.filter((t) => hadPage.has(t.key) && theirTomb.has(t.key) && savedUnseen(hadPage.get(t.key), theirTomb.get(t.key)));
  if (kept.length) {
    const back = new Set(kept.map((t) => t.key));
    state.tombstones = state.tombstones.filter((t) => !back.has(t.key));
    state.records = [...state.records, ...kept.map((t) => revive(t.record, t.deletedAt, now))].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  const live = new Set(state.records.map((r) => r.key));
  const dead = new Set(state.tombstones.map((t) => t.key));
  const putPages = state.records.filter((r) => !same(hadPage.get(r.key), r));
  const putTombs = state.tombstones.filter((t) => !same(hadTomb.get(t.key), t));
  // Only a tombstone removes a page. A page the other copy simply does not have stays.
  const dropPages = local.records.map((r) => r.key).filter((k) => dead.has(k));
  const dropTombs = local.tombstones.map((t) => t.key).filter((k) => !dead.has(k));
  const summary = {
    state,
    added: state.records.filter((r) => !hadPage.has(r.key) && !hadTomb.has(r.key)).length,
    removed: dropPages.length,
    revived: local.tombstones.filter((t) => live.has(t.key)).length,
    changed: putPages.length + putTombs.length + dropPages.length + dropTombs.length,
    applied: true,
  };
  if (confirm && !(await confirm(summary))) return { ...summary, applied: false };
  // The library page writes through its own queue, so a page may have changed since it
  // was read above. Such a page is left exactly as it is now; the change it just got
  // starts another sync, which merges it properly.
  const touched = [...new Set([...putPages.map((r) => r.key), ...putTombs.map((t) => t.key), ...dropPages])];
  const stored = await store.getMany(touched);
  const moved = new Set(touched.filter((k) => !same(hadPage.get(k), stored.get(k))));
  const steady = (k) => !moved.has(k);
  await store.putMany(putPages.filter((r) => steady(r.key)));
  await store.putTombstones(putTombs.filter((t) => steady(t.key)));
  await store.remove(dropPages.filter(steady));
  await store.removeTombstones(dropTombs.filter(steady));
  return summary;
}
