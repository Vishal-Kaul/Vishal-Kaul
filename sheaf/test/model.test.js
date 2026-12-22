import test from "node:test";
import assert from "node:assert/strict";
import { newRecord, applyEdit, upgradeRecord, countVisit, BASE } from "../lib/records.js";
import { createStore, memoryArea } from "../lib/store.js";
import { migrate } from "../lib/migrate.js";
import { SCHEMA_VERSION } from "../lib/config.js";

const fields = { url: "https://example.com/a", name: "A", category: "Blog", subcategory: "Design", categorySource: "rules" };
// A record exactly as version 1 stored it.
const v1 = (over = {}) => ({
  key: "https://example.com/a", url: "https://example.com/a", name: "A", category: "Blog", subcategory: "Design",
  categorySource: "rules", visits: 7, savedAt: 100, lastVisitedAt: 900, updatedAt: 900, ...over,
});

test("a new record counts its first visit for this device and carries the edit stamps", () => {
  const r = newRecord(fields, 1000, "dev1");
  assert.deepEqual(r.visitsBy, { dev1: 1 });
  assert.equal(r.visits, 1);
  assert.deepEqual([r.editedAt, r.nameEditedAt, r.categoryEditedAt], [1000, 0, 0]);
});

test("a visit adds to this device's counter only and never touches the edit stamps", () => {
  const r = newRecord(fields, 1000, "dev1");
  const a = countVisit(countVisit(r, "dev1", 2000), "dev2", 3000);
  assert.deepEqual(a.visitsBy, { dev1: 2, dev2: 1 });
  assert.equal(a.visits, 3);
  assert.deepEqual([a.lastVisitedAt, a.updatedAt], [3000, 3000]);
  assert.deepEqual([a.editedAt, a.nameEditedAt, a.categoryEditedAt], [1000, 0, 0]);
});

test("renaming stamps the name, re-filing stamps the category, and each leaves the other alone", () => {
  const r = newRecord(fields, 1000, "dev1");
  const named = applyEdit(r, { name: "B" }, 2000);
  assert.deepEqual([named.name, named.nameEditedAt, named.categoryEditedAt, named.editedAt], ["B", 2000, 0, 2000]);
  const filed = applyEdit(named, { category: "Product", subcategory: "Dev tool" }, 3000);
  assert.deepEqual([filed.categorySource, filed.nameEditedAt, filed.categoryEditedAt, filed.editedAt], ["user", 2000, 3000, 3000]);
  // saving the edit form without changing anything is not an edit
  const same = applyEdit(filed, { name: "B", category: "Product", subcategory: "Dev tool" }, 4000);
  assert.deepEqual([same.nameEditedAt, same.categoryEditedAt, same.editedAt], [2000, 3000, 3000]);
});

test("an edit made on a clock that runs behind still counts as later than the edit it replaces", () => {
  const r = applyEdit(newRecord(fields, 1000, "dev1"), { name: "B" }, 9000);
  const again = applyEdit(r, { name: "C" }, 5000);
  assert.equal(again.nameEditedAt, 9001);
  assert.equal(again.editedAt, 9001);
});

test("upgrading a version 1 record keeps every visit and the saved date, and is idempotent", () => {
  const up = upgradeRecord(v1());
  assert.equal(up.visits, 7);
  assert.deepEqual(up.visitsBy, { [BASE]: 7 });
  assert.deepEqual([up.savedAt, up.lastVisitedAt, up.editedAt, up.nameEditedAt, up.categoryEditedAt], [100, 900, 100, 0, 0]);
  assert.deepEqual(upgradeRecord(up), up);
});

test("the visible count is always the sum: a count raised by hand goes into the shared counter", () => {
  const r = { ...newRecord(fields, 1000, "dev1"), visits: 9 };
  const up = upgradeRecord(r);
  assert.deepEqual(up.visitsBy, { dev1: 1, [BASE]: 8 });
  assert.equal(up.visits, 9);
  // counters that add up to more than the stored number win: a visit is never dropped
  assert.equal(upgradeRecord({ ...up, visits: 2 }).visits, 9);
  // broken counters are ignored, not trusted
  assert.deepEqual(upgradeRecord({ ...v1(), visitsBy: { x: -4, y: "many", z: 2.5, ok: 3 } }).visitsBy, { ok: 3, [BASE]: 4 });
});

test("this install has one stable random device id, kept in meta", async () => {
  const area = memoryArea();
  const s = createStore(area);
  const id = await s.deviceId();
  assert.match(id, /^[a-z0-9]{12}$/);
  assert.equal(await s.deviceId(), id);
  assert.equal((await s.getMeta()).deviceId, id);
  assert.equal(await createStore(area).deviceId(), id); // survives a restart
  assert.notEqual(await createStore(memoryArea()).deviceId(), id);
});

test("tombstones are stored apart from pages", async () => {
  const s = createStore(memoryArea());
  await s.put(newRecord(fields, 1000, "d"));
  await s.putTombstones([{ key: "https://gone.example.com/", deletedAt: 50, record: null }]);
  assert.equal((await s.all()).length, 1);
  assert.deepEqual(await s.tombstones(), [{ key: "https://gone.example.com/", deletedAt: 50, record: null }]);
  assert.equal((await s.getTombstone("https://gone.example.com/")).deletedAt, 50);
  await s.removeTombstones(["https://gone.example.com/"]);
  assert.deepEqual(await s.tombstones(), []);
  assert.equal(await s.getTombstone("https://gone.example.com/"), null);
});

test("migrate upgrades every stored record in place, after keeping a copy of how things were", async () => {
  const area = memoryArea();
  const s = createStore(area);
  const old = [v1(), v1({ key: "https://example.com/b", url: "https://example.com/b", visits: 31, savedAt: 5, categorySource: "user" })];
  await area.set({ "page:https://example.com/a": old[0], "page:https://example.com/b": old[1] });

  const first = await migrate(s, 5000);
  assert.equal(first.upgraded, 2);
  const all = (await s.all()).sort((x, y) => x.key.localeCompare(y.key));
  assert.deepEqual(all.map((r) => [r.visits, r.savedAt, r.lastVisitedAt]), [[7, 100, 900], [31, 5, 900]]);
  assert.deepEqual(all.map((r) => r.visitsBy), [{ [BASE]: 7 }, { [BASE]: 31 }]);
  for (const r of all) assert.deepEqual(upgradeRecord(r), r);
  const meta = await s.getMeta();
  assert.equal(meta.schemaVersion, SCHEMA_VERSION);
  assert.match(meta.deviceId, /^[a-z0-9]{12}$/);
  const snap = await s.getSnapshot("before-v2");
  assert.equal(snap.at, 5000);
  assert.deepEqual(snap.records.sort((x, y) => x.key.localeCompare(y.key)), old);

  // running it again changes nothing
  const before = JSON.stringify(await area.get(null));
  const second = await migrate(s, 9000);
  assert.equal(second.upgraded, 0);
  assert.equal(JSON.stringify(await area.get(null)), before);

  // the copy is dropped once the upgrade is a month old
  await migrate(s, 5000 + 31 * 86400000);
  assert.equal(await s.getSnapshot("before-v2"), null);
  assert.equal((await s.all()).length, 2);
});

test("migrate on a fresh install only marks the version", async () => {
  const s = createStore(memoryArea());
  assert.equal((await migrate(s, 1)).upgraded, 0);
  assert.equal((await s.getMeta()).schemaVersion, SCHEMA_VERSION);
  assert.equal(await s.getSnapshot("before-v2"), null);
});

test("a migration that stops half-way loses nothing and finishes on the next run", async () => {
  const area = memoryArea();
  const s = createStore(area);
  const items = {};
  for (let i = 0; i < 5; i++) items[`page:https://example.com/${i}`] = v1({ key: `https://example.com/${i}`, url: `https://example.com/${i}`, visits: i + 2 });
  await area.set(items);
  const realSet = area.set;
  area.set = async (o) => { if (Object.keys(o).some((k) => k.startsWith("page:"))) throw new Error("disk full"); return realSet(o); };
  await assert.rejects(migrate(s, 5000));
  assert.deepEqual((await s.all()).map((r) => r.visits).sort(), [2, 3, 4, 5, 6]);
  assert.notEqual((await s.getMeta()).schemaVersion, SCHEMA_VERSION);
  area.set = realSet;
  assert.equal((await migrate(s, 6000)).upgraded, 5);
  assert.deepEqual((await s.all()).map((r) => r.visits).sort(), [2, 3, 4, 5, 6]);
  assert.equal((await s.getSnapshot("before-v2")).at, 5000); // the first copy is the one that is kept
});
