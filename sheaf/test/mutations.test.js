import test from "node:test";
import assert from "node:assert/strict";
import { deletePages, restorePages, importRecords, applyRemote } from "../lib/mutations.js";
import { savePage } from "../lib/save.js";
import { onTabUrl } from "../lib/visits.js";
import { rekey } from "../lib/rekey.js";
import { readImport } from "../lib/merge.js";
import { toJson, toCsv } from "../lib/csv.js";
import { newRecord, applyEdit, upgradeRecord, BASE } from "../lib/records.js";
import { createStore, memoryArea } from "../lib/store.js";

const U = "https://example.com/a";
const sig = (url, title = "A page") => ({ url, title });
async function fresh() {
  const store = createStore(memoryArea());
  return { store, dev: await store.deviceId() };
}

test("saving counts the first visit for this device", async () => {
  const { store, dev } = await fresh();
  const { record } = await savePage(store, { url: U, signals: sig(U) }, 1000);
  assert.deepEqual(record.visitsBy, { [dev]: 1 });
  assert.deepEqual([record.visits, record.editedAt, record.nameEditedAt, record.categoryEditedAt], [1, 1000, 0, 0]);
});

test("a counted visit goes to this device's counter and leaves the edit stamps alone", async () => {
  const { store, dev } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  await store.put(applyEdit(await store.get(U), { name: "Mine" }, 2000));
  await onTabUrl({}, 1, U, 3000, store);
  await onTabUrl({}, 2, U, 4000, store);
  const r = await store.get(U);
  assert.deepEqual(r.visitsBy, { [dev]: 3 });
  assert.deepEqual([r.visits, r.lastVisitedAt, r.editedAt, r.nameEditedAt], [3, 4000, 2000, 2000]);
});

test("a visit to a record of the old shape upgrades it and keeps its count", async () => {
  const { store, dev } = await fresh();
  await store.put({ key: U, url: U, name: "Old", category: "Blog", subcategory: "Design", categorySource: "rules", visits: 7, savedAt: 100, lastVisitedAt: 900, updatedAt: 900 });
  await onTabUrl({}, 1, U, 3000, store);
  const r = await store.get(U);
  assert.deepEqual(r.visitsBy, { [BASE]: 7, [dev]: 1 });
  assert.equal(r.visits, 8);
  assert.equal(r.editedAt, 100);
});

test("deleting writes a tombstone that keeps the page, single or many at once", async () => {
  const { store } = await fresh();
  for (const u of ["https://example.com/a", "https://example.com/b", "https://example.com/c"]) await savePage(store, { url: u, signals: sig(u) }, 1000);
  const made = await deletePages(store, ["https://example.com/a", "https://example.com/b", "https://example.com/missing"], 5000);
  assert.deepEqual(made.map((t) => [t.key, t.deletedAt]), [["https://example.com/a", 5000], ["https://example.com/b", 5000]]);
  assert.deepEqual((await store.all()).map((r) => r.key), ["https://example.com/c"]);
  const tombs = await store.tombstones();
  assert.equal(tombs.length, 2);
  assert.equal(tombs[0].record.savedAt, 1000);
});

test("a delete is stamped later than the page's last edit even when this clock runs behind", async () => {
  const { store } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 9000);
  const [t] = await deletePages(store, [U], 5000);
  assert.equal(t.deletedAt, 9001);
});

test("the tombstone is written before the page is removed", async () => {
  const area = memoryArea();
  const store = createStore(area);
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  const realRemove = area.remove;
  area.remove = async (keys) => { if ([].concat(keys).some((k) => k.startsWith("page:"))) throw new Error("stopped"); return realRemove(keys); };
  await assert.rejects(deletePages(store, [U], 5000));
  // a delete that could not finish is taken back whole: the page stays and no tombstone waits to remove it later
  assert.equal((await store.all()).length, 1);
  assert.deepEqual(await store.tombstones(), []);
  area.remove = realRemove;
  // and the order is tombstone first: at no moment is the page gone with nothing to show for it
  const seen = [];
  const realSet = area.set;
  area.set = async (o) => { seen.push(...Object.keys(o).map((k) => "set " + k.split(":")[0])); return realSet(o); };
  area.remove = async (keys) => { seen.push(...[].concat(keys).map((k) => "remove " + k.split(":")[0])); return realRemove(keys); };
  await deletePages(store, [U], 6000);
  assert.deepEqual(seen, ["set gone", "remove page"]);
  assert.equal((await store.all()).length, 0);
  assert.equal((await store.tombstones()).length, 1);
});

test("Undo brings the pages back as they were, removes the tombstones it made, and outranks the delete", async () => {
  const { store } = await fresh();
  for (const u of ["https://example.com/a", "https://example.com/b"]) await savePage(store, { url: u, signals: sig(u) }, 1000);
  await onTabUrl({}, 1, "https://example.com/a", 2000, store);
  const before = await store.all();
  const made = await deletePages(store, before.map((r) => r.key), 5000);
  await restorePages(store, before, 6000);
  const after = await store.all();
  assert.deepEqual(await store.tombstones(), []);
  assert.deepEqual(after.map((r) => [r.key, r.visits, r.savedAt, r.name]), before.map((r) => [r.key, r.visits, r.savedAt, r.name]));
  for (const r of after) assert.ok(r.editedAt > made[0].deletedAt, "a copy of the delete that already reached the sheet must lose");
});

test("Undo leaves alone a page that was saved again in the meantime", async () => {
  const { store } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  const before = await store.all();
  await deletePages(store, [U], 5000);
  await savePage(store, { url: U, signals: sig(U) }, 5500);
  await store.put(applyEdit(await store.get(U), { name: "Renamed since" }, 5600));
  await restorePages(store, before, 6000);
  assert.equal((await store.get(U)).name, "Renamed since");
  assert.deepEqual(await store.tombstones(), []);
});

test("Undo still works from the copies it was given when the tombstone is no longer there", async () => {
  const { store } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  const before = await store.all();
  await deletePages(store, [U], 5000);
  await store.removeTombstones([U]);
  await restorePages(store, before, 6000);
  assert.equal((await store.all()).length, 1);
});

test("saving a deleted page brings it back with its history, and the save wins over the delete", async () => {
  const { store, dev } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  await onTabUrl({}, 1, U, 2000, store);
  const [t] = await deletePages(store, [U], 5000);
  const out = await savePage(store, { url: U, signals: sig(U, "New title") }, 7000);
  assert.equal(out.status, "saved");
  assert.deepEqual([out.record.savedAt, out.record.visits, out.record.editedAt], [1000, 3, 7000]);
  assert.deepEqual(out.record.visitsBy, { [dev]: 3 });
  assert.ok(out.record.editedAt > t.deletedAt);
  assert.deepEqual(await store.tombstones(), []);
  assert.deepEqual(await store.get(U), out.record);
});

test("saving a page whose tombstone carries nothing starts it afresh, later than the delete", async () => {
  const { store } = await fresh();
  await store.putTombstones([{ key: U, deletedAt: 9000 }]);
  const out = await savePage(store, { url: U, signals: sig(U) }, 7000); // this clock runs behind
  assert.equal(out.record.editedAt, 9001);
  assert.deepEqual(await store.tombstones(), []);
});

test("import: new pages get the file's count in the shared counter, existing pages keep the higher total", async () => {
  const { store, dev } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  const csv = "name,url,visits\r\nA,https://example.com/a,5\r\nB,https://example.com/b,3\r\n";
  const out = await importRecords(store, readImport(csv, "x.csv", 8000), 8000);
  assert.deepEqual([out.added, out.updated], [1, 1]);
  const a = await store.get(U);
  assert.deepEqual(a.visitsBy, { [dev]: 1, [BASE]: 4 });
  assert.equal(a.visits, 5);
  const b = await store.get("https://example.com/b");
  assert.deepEqual(b.visitsBy, { [BASE]: 3 });
  assert.deepEqual(upgradeRecord(b), b);
  // the same file again changes nothing: counts are not added twice
  const again = await importRecords(store, readImport(csv, "x.csv", 9000), 9000);
  assert.deepEqual([again.added, again.updated], [0, 0]);
  assert.equal((await store.get(U)).visits, 5);
});

test("import: a name or category typed in a spreadsheet is stamped as the user's edit", async () => {
  const { store } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  await importRecords(store, readImport("Site,Link,Category\r\nMy name,https://example.com/a,Product · Dev tool\r\n", "x.csv", 8000), 8000);
  const r = await store.get(U);
  assert.deepEqual([r.name, r.category, r.categorySource, r.nameEditedAt, r.categoryEditedAt, r.editedAt], ["My name", "Product", "user", 8000, 8000, 8000]);
});

test("import: a backup made by the earlier version still imports, into an empty or a full library", async () => {
  const v1 = JSON.stringify({ schemaVersion: 1, exportedAt: "2026-11-30T00:00:00.000Z", records: [
    { key: U, url: U, name: "Old", category: "Blog", subcategory: "Design", categorySource: "user", visits: 12, savedAt: 100, lastVisitedAt: 900, updatedAt: 900 },
  ] });
  const { store } = await fresh();
  const out = await importRecords(store, readImport(v1, "sheaf-backup.json", 8000), 8000);
  assert.equal(out.added, 1);
  const r = await store.get(U);
  assert.deepEqual([r.visits, r.savedAt, r.lastVisitedAt, r.categorySource], [12, 100, 900, "user"]);
  assert.deepEqual(r.visitsBy, { [BASE]: 12 });
  assert.deepEqual(upgradeRecord(r), r);
  const csvV1 = "name,url,category,subcategory,visits,saved_at,category_source,last_visited_at,updated_at\r\nOld,https://example.com/a,Blog,Design,20,1970-01-01T00:00:00.050Z,user,1970-01-01T00:00:00.900Z,1970-01-01T00:00:00.900Z\r\n";
  await importRecords(store, readImport(csvV1, "x.csv", 9000), 9000);
  const r2 = await store.get(U);
  assert.deepEqual([r2.visits, r2.savedAt], [20, 50]);
});

test("import: a backup of today's shape restores per-device counts and edit stamps exactly, on any device", async () => {
  const a = await fresh();
  await savePage(a.store, { url: U, signals: sig(U) }, 1000);
  await onTabUrl({}, 1, U, 2000, a.store);
  await a.store.put(applyEdit(await a.store.get(U), { name: "Mine" }, 3000));
  const backup = toJson(await a.store.all(), 4000);

  const b = await fresh();
  await savePage(b.store, { url: U, signals: sig(U) }, 1500);
  await importRecords(b.store, readImport(backup, "b.json", 8000), 8000);
  const r = await b.store.get(U);
  assert.deepEqual(r.visitsBy, { [a.dev]: 2, [b.dev]: 1 });
  assert.deepEqual([r.visits, r.name, r.nameEditedAt, r.savedAt], [3, "Mine", 3000, 1000]);
  // restoring it twice, or onto the device it came from, adds nothing
  await importRecords(b.store, readImport(backup, "b.json", 9000), 9000);
  assert.equal((await b.store.get(U)).visits, 3);
  const same = await importRecords(a.store, readImport(backup, "b.json", 9000), 9000);
  assert.deepEqual([same.added, same.updated], [0, 0]);
});

test("import: a page in the file that was deleted here comes back, with what the tombstone kept", async () => {
  const { store, dev } = await fresh();
  await savePage(store, { url: U, signals: sig(U) }, 1000);
  await onTabUrl({}, 1, U, 2000, store);
  const [t] = await deletePages(store, [U], 5000);
  const out = await importRecords(store, readImport("url\r\nhttps://example.com/a\r\n", "x.csv", 4000), 4000);
  assert.equal(out.added, 1);
  const r = await store.get(U);
  assert.ok(r.editedAt > t.deletedAt);
  assert.deepEqual(r.visitsBy, { [dev]: 2 });
  assert.deepEqual(await store.tombstones(), []);
});

test("rekey keeps per-device counts and stamps when it moves or folds a record", async () => {
  const { store } = await fresh();
  const mk = (url, over) => ({ ...newRecord({ url, name: "A", category: "Blog", subcategory: "Design", categorySource: "rules" }, 1000, "devA"), ...over });
  const old = applyEdit(mk("https://example.com/a?ref=hn", { key: "https://example.com/a", visitsBy: { devA: 4, devB: 2 }, visits: 6, savedAt: 100 }), { name: "Named" }, 3000);
  const there = mk("https://example.com/a?ref=hn", { visitsBy: { devA: 1, devC: 5 }, visits: 6, savedAt: 900 });
  await store.putMany([old, there]);
  assert.equal(await rekey(store, 5000), 1);
  const [r] = await store.all();
  assert.deepEqual(r.visitsBy, { devA: 4, devB: 2, devC: 5 });
  assert.deepEqual([r.visits, r.savedAt, r.name, r.nameEditedAt], [11, 100, "Named", 3000]);
});

test("applyRemote folds a remote copy into the store: writes first, removes only what a tombstone covers", async () => {
  const { store } = await fresh();
  for (const u of ["https://example.com/a", "https://example.com/b", "https://example.com/c"]) await savePage(store, { url: u, signals: sig(u) }, 1000);
  await deletePages(store, ["https://example.com/c"], 1500);
  const b = await store.get("https://example.com/b");
  const remote = {
    records: [
      newRecord({ url: "https://example.com/new", name: "New", category: "Blog", subcategory: "Design", categorySource: "rules" }, 2000, "other"),
      newRecord({ url: "https://example.com/c", name: "Back", category: "Blog", subcategory: "Design", categorySource: "rules" }, 3000, "other"),
    ],
    tombstones: [{ key: b.key, deletedAt: 3 * 86400000, record: null }, { key: "https://example.com/never", deletedAt: 10, record: null }],
  };
  const out = await applyRemote(store, remote, 4 * 86400000);
  assert.deepEqual((await store.all()).map((r) => r.key).sort(), ["https://example.com/a", "https://example.com/c", "https://example.com/new"]);
  const tombs = await store.tombstones();
  assert.deepEqual(tombs.map((t) => t.key).sort(), ["https://example.com/b", "https://example.com/never"]);
  assert.equal(tombs.find((t) => t.key === b.key).record.savedAt, 1000); // the deleted page is kept inside its tombstone
  assert.deepEqual([out.added, out.removed, out.revived], [1, 1, 1]);
  assert.deepEqual(out.state.records.map((r) => r.key), ["https://example.com/a", "https://example.com/c", "https://example.com/new"]);
  // an empty or missing remote copy changes nothing: it never means "delete everything"
  const again = await applyRemote(store, { records: [], tombstones: [] }, 5 * 86400000);
  assert.deepEqual([again.added, again.removed, again.revived, again.changed], [0, 0, 0, 0]);
  assert.equal((await store.all()).length, 3);
});

test("applyRemote drops tombstones 90 days older than the newest delete, whatever this computer's clock says", async () => {
  const DAY = 86400000;
  const base = 200 * DAY;
  const remote = { records: [], tombstones: [{ key: "https://example.com/newest", deletedAt: base, record: null }] };
  const states = [];
  for (const clock of [base, base + 5 * 365 * DAY, base - 10 * 365 * DAY]) {
    const { store } = await fresh();
    await store.putTombstones([{ key: "https://example.com/old", deletedAt: base - 91 * DAY }, { key: "https://example.com/recent", deletedAt: base - 5 * DAY }]);
    const out = await applyRemote(store, remote, clock);
    assert.deepEqual((await store.tombstones()).map((t) => t.key).sort(), ["https://example.com/newest", "https://example.com/recent"]);
    states.push(out.state);
  }
  assert.deepEqual(states[1], states[0]);
  assert.deepEqual(states[2], states[0]);
});

const page = (url, at, dev = "other", name = "A page") => newRecord({ url, name, category: "Blog", subcategory: "Design", categorySource: "rules" }, at, dev);

test("applyRemote: a page saved here that the deleting computer never saw is kept, even when that computer's clock is hours ahead", async () => {
  const HOUR = 3600000;
  const T = 100 * 86400000;
  const { store } = await fresh();
  // the other computer, three hours fast, saved the page long ago and has now deleted it
  const theirs = page(U, T - 30 * 86400000);
  const remote = { records: [], tombstones: [{ key: U, deletedAt: T + 3 * HOUR, record: theirs }] };
  // ten minutes later this computer, which never had the page, saves it
  await savePage(store, { url: U, signals: sig(U) }, T + 10 * 60000);
  const out = await applyRemote(store, remote, T + 11 * 60000);
  const kept = await store.get(U);
  assert.ok(kept, "the page saved here is still here");
  assert.ok(kept.editedAt > T + 3 * HOUR, "and it now outranks the delete everywhere");
  assert.equal(await store.getTombstone(U), null);
  assert.equal(out.removed, 0);
  assert.deepEqual(out.state.records.map((r) => r.key), [U]);
  assert.deepEqual(out.state.tombstones, []);
  assert.equal(kept.savedAt, theirs.savedAt); // with the history the delete carried
});

test("applyRemote: a delete still removes a page this computer got from the other one, and one saved here long before", async () => {
  const T = 100 * 86400000;
  // the same page on both, visited here a minute before it was deleted there
  const a = await fresh();
  const shared = page(U, T - 3600000);
  await a.store.put(shared);
  await onTabUrl({}, 1, U, T - 60000, a.store);
  let out = await applyRemote(a.store, { records: [], tombstones: [{ key: U, deletedAt: T, record: shared }] }, T + 1000);
  assert.equal(out.removed, 1);
  assert.equal(await a.store.get(U), null);
  // saved here on its own, months before the delete
  const b = await fresh();
  await savePage(b.store, { url: U, signals: sig(U) }, T - 60 * 86400000);
  out = await applyRemote(b.store, { records: [], tombstones: [{ key: U, deletedAt: T, record: page(U, T - 90 * 86400000) }] }, T + 1000);
  assert.equal(out.removed, 1);
  assert.equal(await b.store.get(U), null);
});

test("applyRemote: a write from the library page that lands while the merge is working is not overwritten", async () => {
  const area = memoryArea();
  const store = createStore(area);
  const V = "https://example.com/b";
  await store.putMany([page(U, 1000, "me", "Old name"), page(V, 1000, "me", "Other")]);
  const first = await store.get(U);
  const remote = {
    records: [{ ...first, visitsBy: { ...first.visitsBy, other: 1 }, visits: 2 }],
    tombstones: [{ key: V, deletedAt: 5000, record: await store.get(V) }],
  };
  // the library page has its own queue: its writes can land right after the merge has read
  let hit = false;
  const racing = { ...store, async tombstones() {
    const t = await store.tombstones();
    if (!hit) {
      hit = true;
      await store.put(applyEdit(await store.get(U), { name: "Renamed in the library" }, 6000));
      await store.put(applyEdit(await store.get(V), { name: "Edited after that delete" }, 6000));
    }
    return t;
  } };
  await applyRemote(racing, remote, 7000);
  assert.equal((await store.get(U)).name, "Renamed in the library");
  const v = await store.get(V);
  assert.equal(v.name, "Edited after that delete");
  assert.equal(await store.getTombstone(V), null, "a page is never both live and deleted");
  // the next merge, with nothing in the way, finishes the job
  await applyRemote(store, remote, 8000);
  assert.deepEqual([(await store.get(U)).name, (await store.get(U)).visits], ["Renamed in the library", 2]);
  assert.equal((await store.get(V)).name, "Edited after that delete"); // the edit is later than the delete
});

// chrome.storage hands objects back with their keys in alphabetical order, whatever
// order they were stored in.
function chromeLike(area) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  const writes = [];
  return { writes, get: async (k) => sorted(await area.get(k)), set: async (items) => { writes.push(Object.keys(items)); return area.set(items); }, remove: (k) => area.remove(k) };
}

test("applyRemote: a copy that says the same as the library changes nothing and writes nothing, in whatever order storage returns a record's fields", async () => {
  const area = chromeLike(memoryArea());
  const store = createStore(area);
  await store.putMany([page(U, 1000, "me"), page("https://example.com/b", 2000, "me")]);
  await deletePages(store, ["https://example.com/b"], 3000);
  const remote = { records: [page(U, 1000, "me")], tombstones: [{ key: "https://example.com/b", deletedAt: 3000, record: page("https://example.com/b", 2000, "me") }] };
  area.writes.length = 0;
  const out = await applyRemote(store, remote, 4000);
  assert.equal(out.changed, 0);
  assert.deepEqual(area.writes, []);
});
