import test from "node:test";
import assert from "node:assert/strict";
import { launch, allRecords } from "./fixtures.mjs";
import { readPage } from "../../content/read-page.js";
import { createFakeGoogle } from "../fake-google.js";
import { PRODUCT_NAME } from "../../lib/config.js";

// The real worker, with Google replaced by the in-memory fake. The fake is built inside
// the worker from its own source text and installed through the worker's test hook.
// No request leaves the machine.
export async function installFakeGoogle(worker) {
  await worker.evaluate(`self.__fake = (${createFakeGoogle.toString()})(); self.__sheaf.useGoogle(self.__fake.transport); true`);
}

let env;
test.before(async () => {
  env = await launch();
  await installFakeGoogle(env.worker);
});
test.after(async () => {
  await env.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout");
    await sleep(50);
  }
}
const saveWithSignals = async (page, worker) => {
  const signals = await page.evaluate(`(${readPage.toString()})()`);
  return worker.evaluate((s) => self.__sheaf.saveActive({ signals: s }), signals);
};
const libraryRows = (worker) => worker.evaluate(() => { const [f] = self.__fake.sheets().filter((x) => !x.trashed); return f ? self.__fake.shown(f.id, "Library") : null; });
const alarmNames = async (worker) => (await worker.evaluate(() => chrome.alarms.getAll())).map((a) => a.name).sort();

test("connect from the library page, then saves, sheet edits and disconnect all work through the real worker", async () => {
  const { context, worker, serverUrl, extensionId } = env;
  const page = await context.newPage();
  await page.goto(`${serverUrl}/portfolio.html?sync=1`);
  await page.bringToFront();
  assert.equal((await saveWithSignals(page, worker)).status, "saved");

  // an extension page asks the worker, as the library's "Connect Google" will
  const lib = await context.newPage();
  await lib.goto(`chrome-extension://${extensionId}/library/library.html`);
  await lib.waitForSelector("[data-ready]");
  await lib.evaluate(() => {
    window.__heard = [];
    chrome.runtime.onMessage.addListener((m) => { if (m?.type === "sync-changed") window.__heard.push(m.status.state); });
  });
  const send = (msg) => lib.evaluate((m) => chrome.runtime.sendMessage(m), msg);

  const before = await send({ type: "sync-status" });
  assert.deepEqual([before.connected, before.state, before.email, before.sheetUrl], [false, "idle", null, null]);
  assert.deepEqual(await alarmNames(worker), ["first-backup", "weekly-backup"]);

  const connected = await send({ type: "sync-connect" });
  assert.deepEqual([connected.ok, connected.connected, connected.email], [true, true, "ada@example.com"]);
  assert.equal(await worker.evaluate(() => self.__fake.state.windows), 1);

  // the first sync makes the sheet and fills it
  const status = await waitFor(async () => { const s = await send({ type: "sync-status" }); return s.state === "idle" && s.lastSyncAt ? s : null; });
  assert.match(status.sheetUrl, /^https:\/\/docs\.google\.com\/spreadsheets\/d\/sheet-\d+\/edit$/);
  const [file] = await worker.evaluate(() => self.__fake.sheets().map((f) => ({ name: f.name, tabs: [...f.tabs.keys()] })));
  assert.deepEqual(file, { name: `${PRODUCT_NAME} library`, tabs: ["Library", "Sync"] });
  let rows = await libraryRows(worker);
  assert.deepEqual(rows[0], ["Site", "Link", "Category", "Visits", "Saved", "Sync data"]);
  assert.equal(rows.length, 2);
  assert.match(rows[1][1], /portfolio\.html\?sync=1$/);
  assert.match(rows[1][2], /^Portfolio · /);
  assert.ok((await alarmNames(worker)).includes("sync"));
  assert.ok((await lib.evaluate(() => window.__heard)).includes("syncing"), "the page was told a sync started");
  // the token is in the session only
  const token = (await worker.evaluate(() => chrome.storage.session.get("googleToken"))).googleToken.token;
  assert.ok(!JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null))).includes(token));

  // a save returns at once and reaches the sheet a few seconds later, by itself
  const second = await context.newPage();
  await second.goto(`${serverUrl}/blog.html?sync=2`);
  await second.bringToFront();
  const t0 = Date.now();
  assert.equal((await saveWithSignals(second, worker)).status, "saved");
  assert.ok(Date.now() - t0 < 3000);
  assert.equal((await libraryRows(worker)).length, 2, "not there yet: the save did not wait for the sheet");
  rows = await waitFor(async () => { const r = await libraryRows(worker); return r.length === 3 ? r : null; }, 20000);
  assert.ok(rows.some((r) => /blog\.html\?sync=2$/.test(r[1])));

  // what a phone does to the sheet: a category retyped, a link pasted into a new row
  await worker.evaluate(() => {
    const [f] = self.__fake.sheets();
    const sheet = self.__fake.rows(f.id, "Library");
    sheet.find((r) => /portfolio/.test(r[1]))[2] = "Blog · Design";
    sheet.push(["From the phone", "https://example.org/pasted-on-phone"]);
  });
  const after = await send({ type: "sync-now" });
  assert.deepEqual([after.state, after.error], ["idle", ""]);
  const records = await allRecords(worker);
  assert.equal(records.length, 3);
  const portfolio = records.find((r) => /portfolio/.test(r.url));
  assert.deepEqual([portfolio.category, portfolio.subcategory, portfolio.categorySource], ["Blog", "Design", "user"]);
  assert.equal(records.find((r) => /pasted-on-phone/.test(r.url)).name, "From the phone");
  // the library page shows it without a reload
  await waitFor(() => lib.locator("text=From the phone").count());
  // that was the first time the sheet changed this library: the library as it was is
  // kept first, in storage and as a backup file
  assert.equal((await worker.evaluate(() => self.__sheaf.store.getSnapshot("before-sync"))).records.length, 2);
  assert.ok((await worker.evaluate(() => self.__sheaf.store.getMeta())).lastBackupAt > 0);

  // offline: saving still works, the status is calm
  await worker.evaluate(() => { self.__fake.state.offline = true; });
  const off = await send({ type: "sync-now" });
  assert.deepEqual([off.connected, off.state], [true, "offline"]);
  await worker.evaluate(() => { self.__fake.state.offline = false; });
  assert.equal((await send({ type: "sync-now" })).state, "idle");

  // disconnect: nothing local or in the sheet is touched, and the timer stops
  const gone = await send({ type: "sync-disconnect" });
  assert.deepEqual([gone.connected, gone.email, gone.sheetUrl], [false, null, null]);
  assert.equal((await allRecords(worker)).length, 3);
  assert.equal((await libraryRows(worker)).length, 4);
  assert.deepEqual(await alarmNames(worker), ["weekly-backup"]); // the first backup has been written (above)
  assert.deepEqual(await worker.evaluate(() => chrome.storage.session.get("googleToken")), {});
});

test("a web page's content script cannot drive the sync", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  await page.goto(`${serverUrl}/blog.html?sync=3`);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({ url: u + "*" }))[0].id, `${serverUrl}/blog.html?sync=3`);
  const windows = await worker.evaluate(() => self.__fake.state.windows);
  // run in the page's content-script world, as content/key.js does
  const [res] = await worker.evaluate((id) => chrome.scripting.executeScript({
    target: { tabId: id },
    func: () => Promise.race([
      chrome.runtime.sendMessage({ type: "sync-connect" }).then((r) => r ?? "no answer", () => "no answer"),
      new Promise((r) => setTimeout(() => r("no answer"), 1500)),
    ]),
  }), tabId);
  assert.equal(res.result, "no answer");
  assert.equal(await worker.evaluate(() => self.__fake.state.windows), windows);
  assert.equal((await worker.evaluate(() => self.__sheaf.sync.status())).connected, false);
});
