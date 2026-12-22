import test from "node:test";
import assert from "node:assert/strict";
import { SYNC_ALARM, SYNC_SOON_ALARM, SNAPSHOT_BEFORE_SYNC, CONNECT_NEWS_MS } from "../sync/engine.js";
import { fromSheet, toSheet, LIBRARY_HEADER } from "../lib/sheet-rows.js";
import { normalizeState } from "../lib/sync-merge.js";
import { normalizeUrl } from "../lib/url-key.js";
import { PRODUCT_NAME } from "../lib/config.js";
import { createFakeGoogle } from "./fake-google.js";
import { makeClock, makeDevice } from "./sync-device.js";

const TITLE = `${PRODUCT_NAME} library`;
const MIN = 60000;
const url = (i) => `https://example.com/page-${i}`;
const key = (i) => normalizeUrl(url(i));

function world() {
  const clock = makeClock();
  const fake = createFakeGoogle({ now: clock.now });
  return { clock, fake, device: (opts) => makeDevice(fake, clock, opts) };
}
// Connects and waits for the first sync that connecting starts.
async function connect(dev) {
  const r = await dev.sync.connect();
  assert.equal(r.ok, true);
  await dev.sync.settled();
  return r;
}
const theSheet = (fake) => { const all = fake.sheets(TITLE).filter((f) => !f.trashed); assert.equal(all.length, 1); return all[0]; };
const inSheet = (fake, clock) => {
  const f = theSheet(fake);
  const read = fromSheet({ library: fake.shown(f.id, "Library"), sync: fake.shown(f.id, "Sync") }, clock.now());
  return normalizeState({ records: read.records, tombstones: read.tombstones });
};
const writes = (fake) => fake.state.calls.filter((c) => /values:batchUpdate|:append|batchClear/.test(c)).length;

// ---- the first computer ----

test("connecting makes the sheet and fills it with the library, readable as Site, Link, Category, Visits, Saved", async () => {
  const { clock, fake, device } = world();
  const a = device();
  await a.save(url(1), "First page");
  await a.save(url(2), "Second page");
  await a.visit(url(1));
  const r = await a.sync.connect();
  assert.equal(r.ok, true);
  assert.equal(r.connected, true);
  assert.equal(r.email, "ada@example.com");
  assert.equal(r.state, "syncing");
  await a.sync.settled();

  const f = theSheet(fake);
  const rows = fake.shown(f.id, "Library");
  assert.deepEqual(rows[0], LIBRARY_HEADER);
  assert.deepEqual(rows[1].slice(0, 5), ["Second page", url(2), "Other · Resource", "1", "2026-12-01"]);
  assert.deepEqual(rows[2].slice(0, 5), ["First page", url(1), "Other · Resource", "2", "2026-12-01"]);
  const s = await a.sync.status();
  assert.deepEqual([s.connected, s.email, s.state, s.error, s.lastSyncAt, s.sheetId, s.sheetUrl], [true, "ada@example.com", "idle", "", clock.now(), f.id, `https://docs.google.com/spreadsheets/d/${f.id}/edit`]);
  assert.deepEqual(a.alarms.list.get(SYNC_ALARM).periodInMinutes, 20);
});

test("before connecting, nothing is scheduled and nothing is sent", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  assert.deepEqual(a.timers, []);
  assert.equal(a.alarms.list.size, 0);
  const s = await a.sync.syncNow();
  assert.deepEqual([s.connected, s.state, s.email, s.sheetUrl, s.lastSyncAt], [false, "idle", null, null, null]);
  await a.sync.start();
  assert.deepEqual(fake.state.calls, []);
  assert.equal(fake.state.windows, 0);
});

test("a sync with nothing new reads the sheet and writes nothing", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const before = writes(fake);
  fake.state.calls.length = 0;
  await a.syncNow();
  assert.equal(writes(fake), 0);
  assert.equal(fake.state.calls.length, 2, "one check that the sheet is still there, one read");
  assert.ok(before >= 1);
});

// ---- the second computer ----

test("a second computer that connects receives everything and loses nothing it had", async () => {
  const { fake, clock, device } = world();
  const a = device();
  for (let i = 1; i <= 5; i++) await a.save(url(i), `From A ${i}`);
  await a.edit(url(1), { name: "Renamed on A" });
  await connect(a);

  const b = device();
  await b.save(url(5), "Also on B"); // the same page saved on both
  await b.save(url(6), "Only on B");
  await b.visit(url(6));
  await connect(b);

  assert.equal(fake.sheets(TITLE).length, 1, "B found A's sheet rather than making its own");
  assert.deepEqual(await b.keys(), [1, 2, 3, 4, 5, 6].map(key));
  const onB = Object.fromEntries((await b.store.all()).map((r) => [r.key, r]));
  assert.equal(onB[key(1)].name, "Renamed on A");
  assert.equal(onB[key(6)].visits, 2);
  assert.equal(onB[key(5)].visits, 2, "one save on each computer");
  // A hears of B's page at its next sync, and all three copies agree
  await a.syncNow();
  assert.deepEqual(await a.state(), await b.state());
  assert.deepEqual(inSheet(fake, clock), await a.state());
});

test("the library as it was is kept before the first merge, once, and not overwritten by a second try", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  assert.equal(await a.store.getSnapshot(SNAPSHOT_BEFORE_SYNC), null, "a new empty sheet changes nothing here: no copy needed");

  let backups = 0;
  const b = device({ backup: async () => { backups++; } });
  await b.save(url(2), "B's own");
  // the first try reaches the merge, then the push fails
  fake.failNext(500, { times: 10, match: "values:batchUpdate" });
  await connect(b);
  assert.equal((await b.sync.status()).state, "error");
  const snap = await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC);
  assert.deepEqual(snap.records.map((r) => r.key), [key(2)]);
  assert.equal(snap.sheetId, theSheet(fake).id);
  assert.equal(backups, 1);
  assert.equal((await b.store.all()).length, 2);
  // the second try succeeds; the copy is still the library from before the first merge
  fake.state.failures.length = 0;
  await b.syncNow();
  assert.equal((await b.sync.status()).state, "idle");
  assert.deepEqual(await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC), snap);
  assert.equal(backups, 1, "the first merge with this sheet happened once");
  // even if the worker had died before noting that the merge was done, the copy taken
  // first is the true "before": a repeat must not replace it with the merged library
  await b.store.setMeta({ syncedSheetId: null });
  await b.syncNow();
  assert.deepEqual(await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC), snap);
});

test("the copy kept before the first merge is dropped after 30 days", async () => {
  const { clock, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const b = device();
  await b.save(url(2));
  await connect(b);
  assert.ok(await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC));
  clock.tick(31 * 86400000);
  await b.syncNow();
  assert.equal(await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC), null);
  assert.equal((await b.store.all()).length, 2);
});

// ---- two computers keep in step ----

test("both computers visit the same page: the counts add up", async () => {
  const { device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const b = device();
  await connect(b);
  await a.visit(url(1));
  await a.visit(url(1));
  await b.visit(url(1));
  await b.syncNow();
  await a.syncNow();
  await b.syncNow();
  for (const d of [a, b]) assert.equal((await d.store.get(key(1))).visits, 4);
});

test("a delete on one computer removes the page on the other, and the sheet keeps the tombstone", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await a.save(url(1));
  await a.save(url(2));
  await connect(a);
  const b = device();
  await connect(b);
  await a.remove(url(1));
  await a.syncNow();
  await b.syncNow();
  assert.deepEqual(await b.keys(), [key(2)]);
  assert.deepEqual((await b.store.tombstones()).map((t) => t.key), [key(1)]);
  assert.deepEqual(inSheet(fake, clock).tombstones.map((t) => t.key), [key(1)]);
  assert.equal(fake.shown(theSheet(fake).id, "Library").length, 2, "the row is gone from the sheet, not left behind");
});

test("a row deleted from the sheet by hand deletes nothing; the row comes back", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  await a.save(url(2));
  await connect(a);
  const b = device();
  await connect(b);
  const f = theSheet(fake);
  fake.rows(f.id, "Library").splice(1, 1); // the user deletes a row in the Sheets app
  assert.equal(fake.shown(f.id, "Library").length, 2);
  await b.syncNow();
  await a.syncNow();
  assert.equal((await a.keys()).length, 2);
  assert.equal((await b.keys()).length, 2);
  assert.equal(fake.shown(f.id, "Library").length, 3);
  // and a sheet emptied completely is filled again
  fake.rows(f.id, "Library").length = 0;
  fake.rows(f.id, "Sync").length = 0;
  await a.syncNow();
  assert.equal((await a.keys()).length, 2);
  assert.equal(fake.shown(f.id, "Library").length, 3);
});

test("a category changed by hand in the sheet arrives on the computers", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1), "A page");
  await connect(a);
  const b = device();
  await connect(b);
  const f = theSheet(fake);
  const row = fake.rows(f.id, "Library")[1];
  assert.equal(row[2], "Other · Resource");
  row[2] = "Blog · Design"; // typed in the Sheets app on a phone
  row[0] = "Named on the phone";
  await a.syncNow();
  const onA = await a.store.get(key(1));
  assert.deepEqual([onA.name, onA.category, onA.subcategory, onA.categorySource], ["Named on the phone", "Blog", "Design", "user"]);
  await b.syncNow();
  const onB = await b.store.get(key(1));
  assert.deepEqual([onB.name, onB.category, onB.subcategory, onB.categorySource], ["Named on the phone", "Blog", "Design", "user"]);
  assert.deepEqual(await a.state(), await b.state());
});

test("a link pasted into a new row of the sheet becomes a saved page", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  fake.rows(theSheet(fake).id, "Library").push(["", "https://example.org/pasted"]);
  await a.syncNow();
  assert.ok(await a.store.get("https://example.org/pasted"));
});

// Interleaved saves, visits, edits, deletes and syncs on two computers, from a seed.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const CATS = [["Blog", "Design"], ["Product", "Productivity"], ["Other", "Resource"]];

test("two computers sharing one sheet end up the same, whatever order things happen in", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const rand = rng(seed);
    const pick = (n) => Math.floor(rand() * n);
    const { fake, clock, device } = world();
    const a = device();
    const b = device();
    const everSaved = new Set();
    const everDeleted = new Set();
    // a first merge that would remove pages asks first; here the user always says yes
    const yes = async (d) => { if ((await d.sync.status()).paused) await d.syncNow({ force: true }); };
    // sometimes B connects late, with a library of its own
    await connect(a);
    let bConnected = seed % 3 !== 0;
    if (bConnected) await connect(b);
    for (let step = 0; step < 40; step++) {
      const d = pick(2) ? a : b;
      const i = pick(6);
      const op = pick(10);
      if (op <= 2) { await d.save(url(i), `Title ${seed}.${step}`); everSaved.add(key(i)); }
      else if (op <= 4) await d.visit(url(i));
      else if (op === 5) await d.edit(url(i), { name: `Name ${seed}.${step}` });
      else if (op === 6) { const [category, subcategory] = CATS[pick(3)]; await d.edit(url(i), { category, subcategory }); }
      else if (op === 7) { if (await d.store.get(key(i))) everDeleted.add(key(i)); await d.remove(url(i)); }
      else if (d === b && !bConnected) { await connect(b); await yes(b); bConnected = true; }
      else { await d.syncNow(); await yes(d); }
      if (pick(4) === 0) clock.tick(pick(3) * MIN);
    }
    if (!bConnected) await connect(b);
    for (let round = 0; round < 3; round++) { await a.syncNow(); await yes(a); await b.syncNow(); await yes(b); }
    const [sa, sb] = [await a.state(), await b.state()];
    assert.deepEqual(sa, sb, `seed ${seed}: the two computers differ`);
    assert.deepEqual(inSheet(fake, clock), sa, `seed ${seed}: the sheet differs from the computers`);
    // nothing vanished: every page ever saved is still there, or was deleted by the user
    const live = new Set(sa.records.map((r) => r.key));
    const gone = new Set(sa.tombstones.map((t) => t.key));
    for (const k of everSaved) assert.ok(live.has(k) || (gone.has(k) && everDeleted.has(k)), `seed ${seed}: ${k} was lost`);
    for (const r of sa.records) assert.equal(r.visits, Object.values(r.visitsBy).reduce((x, y) => x + y, 0));
    // and a further sync changes nothing anywhere
    const before = writes(fake);
    await a.syncNow();
    await b.syncNow();
    assert.equal(writes(fake), before, `seed ${seed}: a sync with nothing new wrote to the sheet`);
    assert.equal(fake.sheets(TITLE).length, 1);
  }
});

// ---- a save is never held up, and never lost ----

// A transport that lets a test do something while one request is on its way to Google.
function intercept(fake, match, during) {
  let used = false;
  return {
    identity: fake.transport.identity,
    fetch: async (u, init) => {
      if (!used && String(u).includes(match)) { used = true; await during(); }
      return fake.transport.fetch(u, init);
    },
  };
}

test("a save that lands while the sheet is being read is kept, and reaches the sheet", async () => {
  const { fake, clock } = world();
  const net = { identity: fake.transport.identity, fetch: fake.transport.fetch };
  const a = makeDevice(fake, clock, { net });
  await a.save(url(1));
  await connect(a);
  const b = makeDevice(fake, clock);
  await b.save(url(2));
  await connect(b);
  net.fetch = intercept(fake, "values:batchGet", async () => { await a.save(url(9), "Saved mid-sync"); }).fetch;
  await a.syncNow();
  assert.deepEqual(await a.keys(), [1, 2, 9].map(key), "the save made during the read is there, and so is B's page");
  assert.ok(inSheet(fake, clock).records.some((r) => r.key === key(9)), "and it went up with the same sync");
});

test("a save that lands while the sheet is being written goes up with the next sync, by itself", async () => {
  const { fake, clock } = world();
  const net = { identity: fake.transport.identity, fetch: fake.transport.fetch };
  const a = makeDevice(fake, clock, { net });
  await a.save(url(1));
  await connect(a);
  await a.save(url(2));
  a.timers.fill(null); // the timer from that save is not the one under test
  net.fetch = intercept(fake, "values:batchUpdate", async () => { await a.save(url(3), "Saved during the write"); }).fetch;
  await a.syncNow();
  assert.deepEqual(await a.keys(), [1, 2, 3].map(key));
  assert.equal(inSheet(fake, clock).records.length, 2, "the write was already on its way");
  assert.ok(a.timers.some(Boolean), "a follow-up sync is waiting");
  await a.fireTimers();
  assert.equal(inSheet(fake, clock).records.length, 3);
});

test("two computers writing the sheet at the same moment: one write is overwritten, nothing is lost, and they settle", async () => {
  const { fake, clock } = world();
  const net = { identity: fake.transport.identity, fetch: fake.transport.fetch };
  const a = makeDevice(fake, clock, { net });
  const b = makeDevice(fake, clock);
  await connect(a);
  await connect(b);
  await a.save(url(1), "From A");
  await b.save(url(2), "From B");
  // A has read the sheet and is about to write; B reads, merges and writes in between
  net.fetch = intercept(fake, "values:batchUpdate", async () => { await b.syncNow(); }).fetch;
  await a.syncNow();
  assert.deepEqual(inSheet(fake, clock).records.map((r) => r.key), [key(1)], "A's write replaced B's");
  assert.deepEqual(await b.keys(), [key(2)], "B still has its own page");
  await b.syncNow();
  await a.syncNow();
  assert.deepEqual(await a.keys(), [key(1), key(2)]);
  assert.deepEqual(await a.state(), await b.state());
  assert.deepEqual(inSheet(fake, clock), await a.state());
});

test("saving does not wait for Google: with a request hanging, a save still finishes", async () => {
  const { fake, clock } = world();
  let release;
  const hang = new Promise((r) => { release = r; });
  const net = { identity: fake.transport.identity, fetch: fake.transport.fetch };
  const a = makeDevice(fake, clock, { net });
  await a.save(url(1));
  await connect(a);
  net.fetch = async (u, init) => { await hang; return fake.transport.fetch(u, init); };
  const syncing = a.syncNow();
  const saved = await a.save(url(2)); // would never resolve if it waited behind the sync
  assert.equal(saved.status, "saved");
  assert.equal((await a.sync.status()).state, "syncing");
  release();
  await syncing;
  await a.sync.settled();
});

test("two triggers at once make one sync, not two", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  fake.state.calls.length = 0;
  const [x, y] = [a.sync.syncNow(), a.sync.syncNow()];
  assert.equal(x, y);
  await x;
  assert.equal(fake.state.calls.filter((c) => c.includes("batchGet")).length, 1);
});

// ---- triggers ----

test("a local change syncs a few seconds later; the sync's own writes do not start another", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await connect(a);
  const b = device();
  await connect(b);
  await a.save(url(1));
  await a.visit(url(1));
  assert.equal(a.timers.filter(Boolean).length, 1, "two changes, one timer");
  assert.equal(a.timers.find(Boolean).ms, 8000);
  assert.ok(a.alarms.list.has(SYNC_SOON_ALARM), "an alarm stands by in case the worker sleeps first");
  await a.fireTimers();
  assert.equal(inSheet(fake, clock).records.length, 1);

  // on B the page arrives by sync; its storage change is noticed, and found to be nothing new
  await b.syncNow();
  await b.sync.noteLocalChange();
  fake.state.calls.length = 0;
  await b.fireTimers();
  assert.deepEqual(fake.state.calls, []);
  assert.equal(b.alarms.list.has(SYNC_SOON_ALARM), false);
});

test("the timer alarm and browser start each run a sync", async () => {
  const { fake, device } = world();
  const a = device();
  await connect(a);
  fake.state.calls.length = 0;
  await a.sync.onAlarm(SYNC_ALARM);
  assert.equal(fake.state.calls.filter((c) => c.includes("batchGet")).length, 1);
  await a.sync.start();
  await a.sync.settled();
  assert.equal(fake.state.calls.filter((c) => c.includes("batchGet")).length, 2);
  assert.equal(a.sync.onAlarm("weekly-backup"), null);
});

// ---- when things go wrong ----

test("offline: the save works, the status says offline, and it catches up later", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await connect(a);
  fake.state.offline = true;
  assert.equal((await a.save(url(1))).status, "saved");
  await a.fireTimers();
  let s = await a.sync.status();
  assert.deepEqual([s.connected, s.state, s.error], [true, "offline", "offline"]);
  assert.equal(a.alarms.list.get(SYNC_SOON_ALARM).delayInMinutes, 1, "it will try again by itself");
  fake.state.offline = false;
  await a.sync.onAlarm(SYNC_SOON_ALARM);
  await a.sync.settled();
  s = await a.sync.status();
  assert.deepEqual([s.state, s.error], ["idle", ""]);
  assert.equal(inSheet(fake, clock).records.length, 1);
});

test("an expired sign-in is renewed without the user when Google allows it", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await connect(a);
  clock.tick(90 * MIN);
  await a.save(url(1));
  const s = await a.syncNow();
  assert.equal(s.state, "idle");
  assert.equal(fake.state.windows, 1);
  assert.equal(inSheet(fake, clock).records.length, 1);
});

test("an expired sign-in that cannot be renewed: 'needs-reconnect', no window, nothing lost, and reconnecting catches up", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await connect(a);
  clock.tick(90 * MIN);
  fake.state.silentWorks = false;
  await a.save(url(1));
  a.alarms.list.delete(SYNC_SOON_ALARM);
  let s = await a.syncNow();
  assert.deepEqual([s.connected, s.state, s.error], [true, "needs-reconnect", "auth"]);
  assert.equal(fake.state.windows, 1);
  assert.equal((await a.keys()).length, 1);
  assert.equal(a.alarms.list.has(SYNC_SOON_ALARM), false, "no point retrying until the user reconnects");
  s = await a.sync.connect();
  assert.equal(s.ok, true);
  await a.sync.settled();
  assert.equal((await a.sync.status()).state, "idle");
  assert.equal(fake.state.windows, 2);
  assert.equal(inSheet(fake, clock).records.length, 1);
});

test("429 then success: the sync goes through", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await connect(a);
  await a.save(url(1));
  fake.failNext(429, { match: "values:batchUpdate" });
  const s = await a.syncNow();
  assert.equal(s.state, "idle");
  assert.deepEqual(a.slept, [1000]);
  assert.equal(inSheet(fake, clock).records.length, 1);
});

test("Google busy for longer: the sync backs off and tries later, a little later each time", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await connect(a);
  await a.save(url(1));
  fake.failNext(503, { times: 100 });
  let s = await a.syncNow();
  assert.deepEqual([s.state, s.error], ["error", "busy"]);
  assert.equal(a.alarms.list.get(SYNC_SOON_ALARM).delayInMinutes, 1);
  await a.sync.onAlarm(SYNC_SOON_ALARM);
  await a.sync.settled();
  assert.equal(a.alarms.list.get(SYNC_SOON_ALARM).delayInMinutes, 2);
  fake.state.failures.length = 0;
  await a.sync.onAlarm(SYNC_SOON_ALARM);
  await a.sync.settled();
  s = await a.sync.status();
  assert.equal(s.state, "idle");
  assert.equal(inSheet(fake, clock).records.length, 1);
});

test("the user deletes or bins the sheet: a fresh one is made and the library put back, nothing is deleted here", async () => {
  for (const how of ["remove", "trash"]) {
    const { fake, clock, device } = world();
    const a = device();
    await a.save(url(1));
    await a.save(url(2));
    await connect(a);
    const b = device();
    await connect(b);
    const old = theSheet(fake).id;
    fake[how](old);
    await a.save(url(3));
    const s = await a.syncNow();
    assert.equal(s.state, "idle", how);
    assert.notEqual(s.sheetId, old);
    assert.deepEqual(await a.keys(), [1, 2, 3].map(key), how);
    assert.equal(inSheet(fake, clock).records.length, 3, how);
    // the other computer moves to the same new sheet rather than making a third
    const sb = await b.syncNow();
    assert.equal(sb.sheetId, s.sheetId, how);
    assert.deepEqual(await b.keys(), [1, 2, 3].map(key), how);
    assert.equal(fake.sheets(TITLE).filter((f) => !f.trashed).length, 1, how);
  }
});

test("two sheets with the library's name: both computers use the oldest and keep working", async () => {
  const { fake, clock, device } = world();
  const a = device();
  const b = device();
  await a.save(url(1));
  await b.save(url(2));
  // each made its own before seeing the other's (connected in the same moment)
  const older = fake.addSheet(TITLE, { Library: toSheet({ records: await a.store.all(), tombstones: [] }).library, Sync: [] }, "2026-11-01T00:00:00.000Z");
  fake.addSheet(TITLE, { Library: toSheet({ records: await b.store.all(), tombstones: [] }).library, Sync: [] }, "2026-11-02T00:00:00.000Z");
  await connect(a);
  await connect(b);
  await a.syncNow();
  assert.equal((await a.sync.status()).sheetId, older);
  assert.equal((await b.sync.status()).sheetId, older);
  assert.deepEqual(await a.keys(), [key(1), key(2)]);
  assert.deepEqual(await a.state(), await b.state());
  void clock;
});

test("a merge that would remove most of the library waits for a yes", async () => {
  const { fake, clock, device } = world();
  const a = device();
  for (let i = 0; i < 30; i++) await a.save(url(i));
  await connect(a);
  const b = device();
  await connect(b);
  for (let i = 0; i < 20; i++) await a.remove(url(i));
  await a.syncNow();
  let s = await b.syncNow();
  assert.equal(s.state, "error");
  assert.match(s.error, /^paused: this would remove 20 of 30 pages/);
  assert.deepEqual(s.paused, { removed: 20, total: 30 });
  assert.equal((await b.keys()).length, 30, "nothing removed yet");
  s = await b.sync.handleMessage({ type: "sync-now", force: true });
  assert.equal(s.state, "idle");
  assert.equal(s.paused, null);
  assert.equal((await b.keys()).length, 10);
  void fake; void clock;
});

// ---- disconnecting ----

test("disconnect leaves the library and the sheet as they are and stops syncing", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const rows = fake.shown(theSheet(fake).id, "Library");
  const s = await a.sync.disconnect();
  assert.deepEqual(s, { connected: false, email: null, sheetId: null, sheetUrl: null, lastSyncAt: null, state: "idle", error: "", paused: null, joined: null, connecting: false, connectFailed: null });
  assert.equal(a.alarms.list.size, 0);
  assert.equal((await a.keys()).length, 1);
  assert.deepEqual(fake.shown(theSheet(fake).id, "Library"), rows);
  fake.state.calls.length = 0;
  await a.save(url(2));
  await a.fireTimers();
  await a.sync.onAlarm(SYNC_ALARM);
  assert.deepEqual(fake.state.calls, []);
  void clock;
});

test("disconnecting in the middle of a sync stops it before it writes anything more", async () => {
  const { fake, clock } = world();
  const net = { identity: fake.transport.identity, fetch: fake.transport.fetch };
  const a = makeDevice(fake, clock, { net });
  await a.save(url(1));
  await connect(a);
  const b = makeDevice(fake, clock);
  await b.save(url(2));
  await connect(b);
  let done;
  net.fetch = intercept(fake, "values:batchGet", async () => { done = a.sync.disconnect(); await done; }).fetch;
  await a.syncNow();
  await done;
  assert.deepEqual(await a.keys(), [key(1)], "B's page was not merged in after the disconnect");
  const meta = await a.store.getMeta();
  assert.equal(meta.syncEmail ?? null, null);
  assert.equal(meta.lastSyncAt ?? null, null);
  assert.equal(meta.spreadsheetId ?? null, null);
});

test("disconnecting while the merge waits its turn in the save queue: the merge does not happen", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const b = device();
  await b.save(url(2));
  await connect(b);
  // the save queue is busy while the sheet is read, so the merge has to wait in it
  let release;
  const busy = a.serial(() => new Promise((r) => { release = r; }));
  const syncing = a.syncNow();
  while (!fake.state.calls.at(-1).includes("batchGet")) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  const leaving = a.sync.disconnect();
  release();
  await Promise.all([busy, syncing, leaving]);
  assert.deepEqual(await a.keys(), [key(1)]);
  assert.equal((await a.store.getMeta()).syncEmail ?? null, null);
  void clock;
});

// ---- the message API ----

test("the four messages answer with the status; anything else is not for the sync", async () => {
  const { device } = world();
  const a = device();
  await a.save(url(1));
  assert.equal(a.sync.handleMessage({ type: "save-active" }), null);
  assert.equal((await a.sync.handleMessage({ type: "sync-status" })).connected, false);
  const c = await a.sync.handleMessage({ type: "sync-connect" });
  assert.deepEqual([c.ok, c.connected, c.email, c.state], [true, true, "ada@example.com", "syncing"]);
  await a.sync.settled();
  const n = await a.sync.handleMessage({ type: "sync-now" });
  assert.deepEqual([n.connected, n.state, n.error], [true, "idle", ""]);
  assert.ok(a.notes.some((s) => s.state === "syncing") && a.notes.at(-1).state === "idle", "pages are told when a sync starts and ends");
  const d = await a.sync.handleMessage({ type: "sync-disconnect" });
  assert.equal(d.connected, false);
});

test("a cancelled sign-in answers ok: false and stays disconnected", async () => {
  const { fake, device } = world();
  const a = device();
  fake.state.userCancels = true;
  const c = await a.sync.handleMessage({ type: "sync-connect" });
  assert.deepEqual([c.ok, c.error, c.connected, c.state], [false, "cancelled", false, "idle"]);
  assert.deepEqual(fake.state.calls, []);
});

// ---- what the first sync with a sheet did, for the one sentence the library shows ----

test("the status says how many pages the first sync brought in and how many it sent, until the next connect", async () => {
  const { device } = world();
  const a = device();
  await a.save(url(1));
  await a.save(url(2));
  assert.equal((await a.sync.status()).joined, null);
  await connect(a);
  assert.deepEqual((await a.sync.status()).joined, { received: 0, sent: 2 });

  const b = device();
  await b.save(url(2));
  await b.save(url(3));
  await b.save(url(4));
  await b.save(url(5));
  await connect(b);
  assert.deepEqual((await b.sync.status()).joined, { received: 1, sent: 3 });
  // a later sync is not a first one: the numbers stay those of the first
  await b.save(url(6));
  await b.syncNow();
  assert.deepEqual((await b.sync.status()).joined, { received: 1, sent: 3 });
  await b.sync.disconnect();
  assert.equal((await b.sync.status()).joined, null);
});

// ---- found in review ----

const sheetState = (fake) => fake.state.calls;

test("the first merge with a sheet asks before it removes even one page, and what was here can be put back", async () => {
  const { fake, clock, device } = world();
  const a = device();
  for (let i = 0; i < 15; i++) await a.save(url(i));
  const b = device();
  for (let i = 0; i < 15; i++) { await b.save(url(i)); await b.visit(url(i)); }
  await connect(a);
  clock.tick(60 * 86400000);
  for (let i = 0; i < 9; i++) await a.remove(url(i));
  await a.syncNow();
  clock.tick(21 * 86400000);
  // three weeks later the second computer connects: 9 of its 15 pages were deleted elsewhere
  await connect(b);
  let s = await b.sync.status();
  assert.equal(s.state, "error");
  assert.deepEqual(s.paused, { removed: 9, total: 15 });
  assert.equal((await b.keys()).length, 15, "nothing is removed without a yes");
  assert.equal((await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC)).records.length, 15);
  // a later automatic sync does not go ahead by itself
  await b.sync.onAlarm(SYNC_ALARM);
  await b.sync.settled();
  assert.equal((await b.keys()).length, 15);
  // the user says yes
  s = await b.sync.handleMessage({ type: "sync-now", force: true });
  assert.equal(s.state, "idle");
  assert.equal((await b.keys()).length, 6);
  // and can still have everything back, on both computers, visits and all
  const r = await b.sync.handleMessage({ type: "sync-restore" });
  assert.deepEqual(r.restored, { ok: true, added: 9, updated: 0 });
  await b.syncNow();
  await a.syncNow();
  await b.syncNow();
  assert.equal((await b.keys()).length, 15);
  assert.deepEqual(await a.state(), await b.state());
  assert.deepEqual((await a.state()).tombstones, []);
  for (const rec of (await b.state()).records) assert.equal(rec.visits, 3, "A's save, B's save and B's visit");
  void fake;
});

test("connecting another Google account does not let its sheet delete pages here without a yes", async () => {
  const { fake, clock, device } = world();
  const b = device();
  for (let i = 0; i < 6; i++) await b.save(url(i));
  await connect(b);
  await b.sync.disconnect();
  clock.tick(60 * 86400000);
  // a second account, whose sheet lists two of these pages as deleted
  fake.state.account = "grace@example.com";
  const other = device();
  await other.save(url(0));
  await other.save(url(1));
  await connect(other);
  clock.tick(60 * 86400000);
  await other.remove(url(0));
  await other.remove(url(1));
  await other.syncNow();
  const r = await b.sync.connect();
  assert.equal(r.email, "grace@example.com");
  await b.sync.settled();
  assert.deepEqual((await b.sync.status()).paused, { removed: 2, total: 6 });
  assert.equal((await b.keys()).length, 6);
});

test("the computer that made the sheet also keeps a copy and writes a backup before another computer's library first changes it", async () => {
  const { fake, clock, device } = world();
  let backups = 0;
  const a = device({ backup: async () => { backups++; } });
  for (let i = 0; i < 12; i++) await a.save(url(i));
  await connect(a);
  // syncing alone, with only its own rows in the sheet, changes nothing here: no copy, no backup file
  await a.save(url(12));
  await a.syncNow();
  await a.syncNow();
  assert.equal(await a.store.getSnapshot(SNAPSHOT_BEFORE_SYNC), null);
  assert.equal(backups, 0);
  // a second computer with the same pages, five of them deleted there, joins
  const b = device();
  for (let i = 0; i < 12; i++) await b.save(url(i));
  clock.tick(60 * 86400000);
  for (let i = 0; i < 5; i++) await b.remove(url(i));
  await connect(b);
  assert.equal((await b.sync.status()).state, "idle");
  const s = await a.syncNow();
  assert.deepEqual(s.paused, { removed: 5, total: 13 });
  assert.equal((await a.keys()).length, 13);
  assert.equal(backups, 1);
  assert.equal((await a.store.getSnapshot(SNAPSHOT_BEFORE_SYNC)).records.length, 13);
  await a.syncNow({ force: true });
  assert.equal((await a.keys()).length, 8);
  assert.equal(backups, 1);
  void fake; void clock;
});

test("reconnecting much later takes a new copy instead of keeping one that is months old", async () => {
  const { clock, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const b = device();
  await b.save(url(2));
  await connect(b);
  const old = await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC);
  assert.equal(old.records.length, 1);
  await b.sync.disconnect();
  for (let i = 3; i < 9; i++) await b.save(url(i));
  await a.save(url(20));
  await a.syncNow();
  clock.tick(100 * 86400000);
  await connect(b);
  const snap = await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC);
  assert.equal(snap.records.length, 8, "the library as it was just before this merge");
  await b.syncNow();
  assert.equal((await b.store.getSnapshot(SNAPSHOT_BEFORE_SYNC)).records.length, 8, "and it is not thrown away at the next sync");
});

test("two computers that each made a sheet move to the older one and share it", async () => {
  const { fake, clock, device } = world();
  const a = device();
  const b = device();
  await a.save(url(1));
  await b.save(url(2));
  await connect(a);
  // Drive does not list A's new sheet to B yet, so B makes its own
  fake.failNext(200, { match: "GET /drive/v3/files", body: { files: [] } });
  await connect(b);
  assert.equal(fake.sheets(TITLE).length, 2);
  await a.sync.onAlarm(SYNC_ALARM);
  await b.sync.onAlarm(SYNC_ALARM);
  await a.sync.onAlarm(SYNC_ALARM);
  const [sa, sb] = [await a.sync.status(), await b.sync.status()];
  assert.equal(sa.sheetId, sb.sheetId);
  assert.equal(sa.sheetId, fake.sheets(TITLE).sort((x, y) => (x.createdTime < y.createdTime ? -1 : 1))[0].id);
  assert.deepEqual(await a.keys(), [key(1), key(2)]);
  assert.deepEqual(await a.state(), await b.state());
  void clock;
});

test("a sheet that was renamed is still used: no second sheet is made", async () => {
  const { fake, device } = world();
  const a = device();
  await a.save(url(1));
  await connect(a);
  const f = theSheet(fake);
  f.name = "My links";
  await a.save(url(2));
  const s = await a.syncNow();
  assert.equal(s.sheetId, f.id);
  assert.equal(fake.sheets().length, 1);
  assert.equal(fake.shown(f.id, "Library").length, 3);
});

test("something typed in the sheet while a sync is between reading and writing is not overwritten", async () => {
  const { fake, clock, device } = world();
  const a = device();
  await a.save(url(1), "One");
  await connect(a);
  const f = theSheet(fake);
  // right after the sync has read the sheet, a person on a phone changes a category and pastes a link
  let typed = false;
  const net = {
    identity: fake.transport.identity,
    fetch: async (u, init) => {
      const res = await fake.transport.fetch(u, init);
      if (!typed && String(u).includes("values:batchGet")) {
        typed = true;
        const rows = fake.rows(f.id, "Library");
        rows.find((r) => r[1] === url(1))[2] = "Blog · AI";
        rows.push(["Pasted", url(7)]);
      }
      return res;
    },
  };
  const b = device({ net });
  await b.save(url(2), "Two");
  await connect(b);
  assert.equal(typed, true);
  assert.equal((await b.sync.status()).state, "idle");
  const one = await b.store.get(key(1));
  assert.deepEqual([one.category, one.subcategory, one.categorySource], ["Blog", "AI", "user"]);
  assert.ok(await b.store.get(key(7)), "the pasted link is saved");
  assert.deepEqual(inSheet(fake, clock), await b.state());
  assert.equal(inSheet(fake, clock).records.length, 3);
});

test("a request to Google that never answers does not block syncing for good", async () => {
  const { fake, clock, device } = world();
  const a = device({ timeoutMs: 20 });
  await a.save(url(1));
  await connect(a);
  fake.state.hang = true;
  let s = await a.sync.onAlarm(SYNC_ALARM);
  assert.equal(s.state, "offline");
  fake.state.hang = false;
  await a.save(url(2));
  s = await a.syncNow();
  assert.equal(s.state, "idle");
  assert.equal(inSheet(fake, clock).records.length, 2);
  // the same for a silent sign-in that never comes back
  fake.expireTokens();
  clock.tick(61 * MIN);
  fake.state.silentHangs = true;
  s = await a.syncNow();
  assert.equal(s.state, "offline");
  fake.state.silentHangs = false;
  s = await a.syncNow();
  assert.equal(s.state, "idle");
});

test("the wait between retries keeps growing when the worker is stopped and started again between them", async () => {
  const { fake, clock } = world();
  const { createStore, memoryArea } = await import("../lib/store.js");
  const { createSync } = await import("../sync/engine.js");
  const { fakeAlarms } = await import("./sync-device.js");
  const store = createStore(memoryArea());
  const session = memoryArea();
  const alarms = fakeAlarms();
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  // a worker that has just woken up: nothing in memory, the same storage
  const wake = () => createSync({ store, serial, session, net: fake.transport, now: clock.now, alarms, sleep: async () => {}, setTimer: () => 1, clearTimer: () => {} });
  const first = wake();
  await first.connect();
  await first.settled();
  fake.failNext(503, { times: 1000 });
  const waits = [];
  for (let i = 0; i < 6; i++) {
    const sync = wake();
    await sync.onAlarm(i ? SYNC_SOON_ALARM : SYNC_ALARM);
    await sync.settled();
    waits.push(alarms.list.get(SYNC_SOON_ALARM).delayInMinutes);
  }
  assert.deepEqual(waits, [1, 2, 5, 10, 15, 15]);
  // one success and the count starts again
  fake.state.failures.length = 0;
  await wake().syncNow();
  fake.failNext(503, { times: 1000 });
  const again = wake();
  await again.syncNow();
  assert.equal(alarms.list.get(SYNC_SOON_ALARM).delayInMinutes, 1);
});

// ---- a sign-in started by a page that then closes (the popup) ----

test("while Google's window is open every page hears Connecting, and a second request joins the first", async () => {
  const { fake, device } = world();
  let open;
  const door = new Promise((r) => { open = r; });
  const { identity } = fake.transport;
  const net = { ...fake.transport, identity: { ...identity, launchWebAuthFlow: async (d) => { if (d.interactive) await door; return identity.launchWebAuthFlow(d); } } };
  const a = device({ net });
  await a.save(url(1));
  const first = a.sync.connect();
  const second = a.sync.connect();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await a.sync.status()).connecting, true);
  assert.equal(a.notes.at(-1).connecting, true, "open pages are told");
  assert.equal(a.notes.at(-1).connected, false);
  open();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(fake.state.windows, 1, "one window, not two");
  await a.sync.settled();
  const s = await a.sync.status();
  assert.deepEqual([s.connected, s.connecting, s.connectFailed, s.state], [true, false, null, "idle"]);
  assert.equal(a.notes.at(-1).connected, true);
});

test("a sign-in that fails is remembered for a short while, so a page opened afterwards can say so", async () => {
  const { clock, fake, device } = world();
  const a = device();
  fake.state.userCancels = true;
  const r = await a.sync.connect();
  assert.deepEqual([r.ok, r.error, r.connected, r.connecting], [false, "cancelled", false, false]);
  assert.deepEqual(r.connectFailed, { error: "cancelled", at: clock.now() });
  assert.deepEqual(a.notes.at(-1).connectFailed, { error: "cancelled", at: clock.now() }, "open pages are told");
  // a page opened later (the popup closed when Google's window opened) asks and is told
  clock.tick(30000);
  assert.equal((await a.sync.status()).connectFailed.error, "cancelled");
  // and it is not said for ever
  clock.tick(CONNECT_NEWS_MS);
  assert.equal((await a.sync.status()).connectFailed, null);

  // no connection: said as such
  fake.state.userCancels = false;
  fake.state.offline = true;
  assert.equal((await a.sync.connect()).connectFailed.error, "offline");
  // trying again forgets the old failure, and connecting clears it
  fake.state.offline = false;
  const ok = await a.sync.connect();
  assert.deepEqual([ok.ok, ok.connectFailed], [true, null]);
  await a.sync.settled();
});

test("a failed sign-in that a page has shown is not told to the next page", async () => {
  const { fake, device } = world();
  const a = device();
  fake.state.userCancels = true;
  await a.sync.connect();
  assert.equal((await a.sync.status()).connectFailed.error, "cancelled");
  const seen = await a.sync.handleMessage({ type: "sync-connect-seen" });
  assert.deepEqual([seen.connected, seen.connectFailed], [false, null]);
  assert.equal((await a.sync.status()).connectFailed, null);
  // the next failure is news again
  assert.equal((await a.sync.connect()).connectFailed.error, "cancelled");
});

test("disconnecting forgets a failed sign-in", async () => {
  const { fake, device } = world();
  const a = device();
  fake.state.userCancels = true;
  await a.sync.connect();
  assert.ok((await a.sync.status()).connectFailed);
  assert.equal((await a.sync.disconnect()).connectFailed, null);
});
