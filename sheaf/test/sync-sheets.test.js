import test from "node:test";
import assert from "node:assert/strict";
import { createAuth, SyncError } from "../sync/google.js";
import { createSheets, sheetUrl } from "../sync/sheets.js";
import { createStore, memoryArea } from "../lib/store.js";
import { PRODUCT_NAME } from "../lib/config.js";
import { LIBRARY_HEADER, SYNC_HEADER, toSheet, fromSheet } from "../lib/sheet-rows.js";
import { newRecord } from "../lib/records.js";
import { createFakeGoogle } from "./fake-google.js";
import { makeClock } from "./sync-device.js";

const TITLE = `${PRODUCT_NAME} library`;
async function setup() {
  const clock = makeClock();
  const fake = createFakeGoogle({ now: clock.now });
  const store = createStore(memoryArea());
  const auth = createAuth({ store, session: memoryArea(), net: fake.transport, now: clock.now });
  const slept = [];
  const sheets = createSheets({ net: fake.transport, auth, sleep: async (ms) => { slept.push(ms); } });
  await auth.connect();
  fake.state.calls.length = 0;
  return { clock, fake, store, auth, sheets, slept };
}
const page = (i, now = 1000) => newRecord({ url: `https://example.com/p${i}`, name: `Page ${i}`, category: "Blog", subcategory: "Design", categorySource: "rules" }, now + i, "devA");
const rowsFor = (n) => toSheet({ records: Array.from({ length: n }, (_, i) => page(i)), tombstones: [] });
const code = (c) => (e) => e instanceof SyncError && e.code === c;

test("with no library sheet yet, one is made: named after the product, header in place, bold and frozen", async () => {
  const { fake, sheets } = await setup();
  assert.equal(await sheets.find(), null);
  const id = await sheets.create();
  const [file] = fake.sheets();
  assert.equal(file.id, id);
  assert.equal(file.name, TITLE);
  assert.deepEqual([...file.tabs.keys()], ["Library", "Sync"]);
  assert.deepEqual(fake.shown(id, "Library"), [LIBRARY_HEADER]);
  assert.deepEqual(fake.shown(id, "Sync"), [SYNC_HEADER]);
  const lib = file.meta.Library;
  assert.equal(lib.properties.gridProperties.frozenRowCount, 1);
  assert.ok(lib.data[0].rowData[0].values.every((c) => c.userEnteredFormat.textFormat.bold === true));
  assert.equal(lib.data[0].columnMetadata.length, LIBRARY_HEADER.length);
  assert.equal(await sheets.find(), id);
  assert.deepEqual(fake.state.calls, ["GET /drive/v3/files", "POST /v4/spreadsheets", "GET /drive/v3/files"]);
  assert.equal(sheetUrl(id), `https://docs.google.com/spreadsheets/d/${id}/edit`);
});

test("if Google refuses the formatted sheet, a plain one with both tabs is made instead", async () => {
  const { fake, sheets } = await setup();
  fake.state.richCreate = false;
  const id = await sheets.create();
  assert.deepEqual([...fake.files.get(id).tabs.keys()], ["Library", "Sync"]);
  await sheets.write(id, rowsFor(2), await sheets.read(id));
  assert.equal(fake.shown(id, "Library").length, 3);
});

test("everything written is read back the same, in one read call and one write call", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  const wanted = rowsFor(3);
  const had = await sheets.read(id);
  fake.state.calls.length = 0;
  assert.equal(await sheets.write(id, wanted, had), 1, "only the Library tab differs");
  assert.deepEqual(fake.state.calls, [`POST /v4/spreadsheets/${id}/values:batchUpdate`]);
  fake.state.calls.length = 0;
  const back = await sheets.read(id);
  assert.deepEqual(fake.state.calls, [`GET /v4/spreadsheets/${id}/values:batchGet`]);
  assert.equal(fromSheet(back, 5000).records.length, 3);
  // already the same: nothing is sent
  fake.state.calls.length = 0;
  assert.equal(await sheets.write(id, wanted, back), 0);
  assert.deepEqual(fake.state.calls, []);
});

test("a shorter library leaves no stale rows at the bottom of the sheet", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  await sheets.write(id, rowsFor(5), await sheets.read(id));
  const had = await sheets.read(id);
  await sheets.write(id, rowsFor(2), had);
  assert.equal(fake.shown(id, "Library").length, 3);
  assert.equal(fromSheet(await sheets.read(id), 5000).records.length, 2);
});

test("a token Google refuses is renewed once and the call goes through", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  fake.expireTokens(); // withdrawn early: our own clock still thinks it is good
  assert.deepEqual((await sheets.read(id)).library, [LIBRARY_HEADER]);
  assert.equal(fake.state.silentAttempts, 1);
});

test("refused again after the renewal, or no renewal possible: it stops quietly with 'auth'", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  fake.failNext(401, { times: 5 });
  await assert.rejects(sheets.read(id), code("auth"));
  assert.equal(fake.state.silentAttempts, 1, "renewed once, not in a loop");
  fake.state.failures.length = 0;
  fake.expireTokens();
  fake.state.silentWorks = false;
  await assert.rejects(sheets.read(id), code("auth"));
  assert.equal(fake.state.windows, 1, "only the window from connecting");
});

test("429 then success: it waits and tries again", async () => {
  const { fake, sheets, slept } = await setup();
  const id = await sheets.create();
  fake.failNext(429);
  assert.deepEqual((await sheets.read(id)).library, [LIBRARY_HEADER]);
  assert.deepEqual(slept, [1000]);
  // Google can say how long to wait
  fake.failNext(503, { retryAfter: 3 });
  await sheets.read(id);
  assert.deepEqual(slept, [1000, 3000]);
  // Drive reports its rate limit as 403: that is not a missing sheet
  fake.failNext(403, { body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } } });
  assert.equal(await sheets.alive(id), true);
});

test("Google still busy after the retries: 'busy', to be tried later", async () => {
  const { fake, sheets, slept } = await setup();
  const id = await sheets.create();
  fake.failNext(500, { times: 10 });
  await assert.rejects(sheets.read(id), code("busy"));
  assert.deepEqual(slept, [1000, 4000]);
});

test("no network: 'offline'", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  fake.state.offline = true;
  await assert.rejects(sheets.read(id), code("offline"));
  await assert.rejects(sheets.find(), code("offline"));
});

test("a sheet that was deleted or put in the bin is reported gone, not empty", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  assert.equal(await sheets.alive(id), true);
  fake.trash(id);
  assert.equal(await sheets.alive(id), false);
  assert.equal(await sheets.find(), null);
  fake.remove(id);
  assert.equal(await sheets.alive(id), false);
  await assert.rejects(sheets.read(id), code("gone"));
  await assert.rejects(sheets.write(id, rowsFor(1), {}), code("gone"));
});

test("two sheets with the library's name: the oldest is used", async () => {
  const { fake, sheets } = await setup();
  const newer = fake.addSheet(TITLE, { Library: [], Sync: [] }, "2026-12-05T00:00:00.000Z");
  const older = fake.addSheet(TITLE, { Library: [], Sync: [] }, "2026-12-01T00:00:00.000Z");
  fake.addSheet("Something else", { Sheet1: [] }, "2020-01-01T00:00:00.000Z");
  assert.equal(await sheets.find(), older);
  fake.trash(older);
  assert.equal(await sheets.find(), newer);
});

test("a tab the user deleted is put back and the read goes on", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  await sheets.write(id, rowsFor(2), await sheets.read(id));
  fake.removeTab(id, "Sync");
  const back = await sheets.read(id);
  assert.equal(back.library.length, 3);
  assert.deepEqual(back.sync, []);
  assert.deepEqual([...fake.files.get(id).tabs.keys()], ["Library", "Sync"]);
});

test("a sheet whose grid is too small is given more rows and then written; it is never emptied first", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  await sheets.write(id, rowsFor(3), await sheets.read(id));
  fake.state.rowLimit = 5;
  const had = await sheets.read(id);
  fake.state.calls.length = 0;
  await sheets.write(id, rowsFor(12), had);
  assert.equal(fake.shown(id, "Library").length, 13);
  assert.equal(fromSheet(await sheets.read(id), 5000).records.length, 12);
  assert.equal(fake.state.calls.filter((c) => /batchClear|:append/.test(c)).length, 0);
});

test("if Google refuses the write, the sheet keeps every row it had", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  await sheets.write(id, rowsFor(5), await sheets.read(id));
  const before = fake.shown(id, "Library");
  assert.equal(before.length, 6);
  const had = await sheets.read(id);
  fake.failNext(400, { times: 9, match: "values:batchUpdate" });
  fake.failNext(400, { times: 9, match: ":append" });
  await assert.rejects(sheets.write(id, rowsFor(6), had), code("bad"));
  assert.deepEqual(fake.shown(id, "Library"), before);
  // a second computer reading now still gets all of it
  assert.equal(fromSheet(await sheets.read(id).catch(() => ({ library: fake.shown(id, "Library") })), 5000).records.length, 5);
});

test("a large library is written a few thousand rows at a time, into a grid made big enough first", async () => {
  const { fake, sheets } = await setup();
  const id = await sheets.create();
  fake.state.rowLimit = 1000;
  const had = await sheets.read(id);
  fake.state.calls.length = 0;
  await sheets.write(id, rowsFor(4500), had);
  const sent = fake.state.calls.filter((c) => c.endsWith("/values:batchUpdate"));
  assert.equal(sent.length, 3);
  assert.equal(fake.shown(id, "Library").length, 4501);
  assert.equal(fromSheet(await sheets.read(id), 5000).records.length, 4500);
  // a later, small change is one call again
  const again = await sheets.read(id);
  fake.state.calls.length = 0;
  await sheets.write(id, rowsFor(4500 - 1), again);
  assert.equal(fromSheet(await sheets.read(id), 5000).records.length, 4499);
});

test("a request Google never answers is given up after a while, as 'offline'", async () => {
  const { fake, store, auth } = await setup();
  const sheets = createSheets({ net: fake.transport, auth, timeoutMs: 20 });
  fake.state.hang = true;
  await assert.rejects(sheets.find(), code("offline"));
});
