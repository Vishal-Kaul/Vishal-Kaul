import { upgradeRecord, revive, after } from "./records.js";
import { mergeImport, mergeOne } from "./merge.js";
import { merge, expireTombstones } from "./sync-merge.js";

// Every change to the library that is more than one write lives here, so the rules that
// keep sync safe are in one place:
//   - a page leaves the library only with a tombstone, and the tombstone is written first;
//   - a page that comes back is stamped later than its delete, so it wins on every device.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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

// Folds another copy of the library (what was read from the sheet) into this one and
// returns the result, which is also what should be written back. Reads and writes the
// store without waiting on anything else, so run it inside the service worker's queue.
//   confirm(summary): optional; return false to stop before anything is written.
// Returns { state, added, removed, revived, changed, applied }.
export async function applyRemote(store, remote, now, { confirm } = {}) {
  const local = await stateOf(store);
  const state = merge(expireTombstones(local, now), expireTombstones({ records: remote?.records || [], tombstones: remote?.tombstones || [] }, now));
  const hadPage = new Map(local.records.map((r) => [r.key, r]));
  const hadTomb = new Map(local.tombstones.map((t) => [t.key, t]));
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
  await store.putMany(putPages);
  await store.putTombstones(putTombs);
  await store.remove(dropPages);
  await store.removeTombstones(dropTombs);
  return summary;
}
