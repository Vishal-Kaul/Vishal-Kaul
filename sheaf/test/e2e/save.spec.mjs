import test from "node:test";
import assert from "node:assert/strict";
import { launch, allRecords } from "./fixtures.mjs";

let env;
test.before(async () => {
  env = await launch();
});
test.after(async () => {
  await env.close();
});

import { readPage } from "../../content/read-page.js";

// activeTab is only granted by a real shortcut press, so run readPage in the page
// ourselves and hand the signals to the worker's test hook.
const saveWithSignals = async (page, worker) => {
  const signals = await page.evaluate(`(${readPage.toString()})()`);
  return worker.evaluate((s) => self.__sheaf.saveActive({ signals: s }), signals);
};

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

test("shortcut flow saves the portfolio page as Portfolio and closes the tab", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  await page.goto(`${serverUrl}/portfolio.html`);
  await page.bringToFront();
  let closed = false;
  page.on("close", () => (closed = true));
  const result = await saveWithSignals(page, worker);
  assert.equal(result.status, "saved");
  await waitFor(() => closed);
  const recs = await allRecords(worker);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].category, "Portfolio");
});

test("visits are counted across same-tab navigation", async () => {
  const { context, worker, serverUrl } = env;
  const save = async (path) => {
    const p = await context.newPage();
    await p.goto(`${serverUrl}/${path}`);
    await p.bringToFront();
    await saveWithSignals(p, worker);
  };
  await save("blog.html"); // portfolio.html already saved by the previous test
  const visits = async (path) =>
    (await allRecords(worker)).find((r) => r.url === `${serverUrl}/${path}`)?.visits;
  assert.equal(await visits("portfolio.html"), 1);
  assert.equal(await visits("blog.html"), 1);

  const tab = await context.newPage();
  await tab.goto(`${serverUrl}/portfolio.html`);
  await waitFor(async () => (await visits("portfolio.html")) === 2);
  await tab.goto(`${serverUrl}/blog.html`);
  await waitFor(async () => (await visits("blog.html")) === 2);
  assert.equal(await visits("portfolio.html"), 2);
  await tab.goBack();
  await waitFor(async () => (await visits("portfolio.html")) === 3);
  assert.equal(await visits("blog.html"), 2);
});

const tabIdOf = (worker, url) =>
  worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
const badge = (worker, tabId) => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
const byUrl = async (worker, url) => (await allRecords(worker)).find((r) => r.url === url);

test("two hash routes of one page are saved as two entries", async () => {
  const { context, worker, serverUrl } = env;
  const open = async (hash) => {
    const p = await context.newPage();
    await p.goto(`${serverUrl}/portfolio.html${hash}`);
    await p.bringToFront();
    return p;
  };
  const before = (await allRecords(worker)).length;
  const a = await open("#/projects/alpha");
  assert.equal((await saveWithSignals(a, worker)).status, "saved");
  await waitFor(() => a.isClosed());
  const b = await open("#/projects/beta");
  assert.equal((await saveWithSignals(b, worker)).status, "saved");
  await waitFor(() => b.isClosed());
  assert.equal((await allRecords(worker)).length, before + 2);
  assert.ok(await byUrl(worker, `${serverUrl}/portfolio.html#/projects/beta`));
});

test("a tab that has moved to another page is not closed", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  await page.goto(`${serverUrl}/portfolio.html#/stale`);
  const stale = await page.evaluate(`(${readPage.toString()})()`);
  await page.goto(`${serverUrl}/blog.html#/now-showing`);
  await page.bringToFront();
  // The page was read while it showed #/stale; by the time it is saved the tab shows something else.
  const result = await worker.evaluate((s) => self.__sheaf.saveActive({ signals: s }), stale);
  assert.equal(result.status, "saved");
  assert.equal(result.tab, "moved");
  await sleep(300);
  assert.equal(page.isClosed(), false);
  assert.ok(await byUrl(worker, `${serverUrl}/portfolio.html#/stale`));
  assert.equal(await byUrl(worker, `${serverUrl}/blog.html#/now-showing`), undefined);
  await page.close();
});

test("an already-saved page only closes the tab that shows it", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  await page.goto(`${serverUrl}/portfolio.html`); // saved by the first test
  const saved = await page.evaluate(`(${readPage.toString()})()`);
  await page.goto(`${serverUrl}/portfolio.html#/projects/gamma`);
  await page.bringToFront();
  const result = await worker.evaluate((s) => self.__sheaf.saveActive({ signals: s }), saved);
  assert.equal(result.status, "exists");
  await sleep(300);
  assert.equal(page.isClosed(), false);
  await page.close();
});

test("when the page cannot be read the tab title is used", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/portfolio.html#/unread`;
  await page.goto(url);
  await page.bringToFront();
  // No override: executeScript is refused here (no activeTab grant), like a page that cannot be read.
  const t0 = Date.now();
  const result = await worker.evaluate(() => self.__sheaf.saveActive());
  assert.equal(result.status, "saved");
  assert.ok(Date.now() - t0 < 3000);
  await waitFor(() => page.isClosed());
  assert.equal((await byUrl(worker, url)).name, "Jane Doe - Designer");
});

test("a pinned tab is saved but stays open", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/blog.html#/pinned`;
  await page.goto(url);
  await page.bringToFront();
  const tabId = await tabIdOf(worker, url);
  await worker.evaluate((id) => chrome.tabs.update(id, { pinned: true }), tabId);
  const result = await saveWithSignals(page, worker);
  assert.equal(result.status, "saved");
  await sleep(300);
  assert.equal(page.isClosed(), false);
  assert.ok(await byUrl(worker, url));
  await page.close();
});

test("the icon files load, a saved tab shows its visit count, and the error mark clears", async () => {
  const { context, worker, serverUrl } = env;
  for (const kind of ["idle", "saved", "done"]) {
    await worker.evaluate((k) => chrome.action.setIcon({ path: self.__sheaf.icon.paths(k) }), kind);
  }
  await worker.evaluate(() => chrome.action.setIcon({ path: self.__sheaf.icon.paths("idle") }));

  const page = await context.newPage();
  const url = `${serverUrl}/blog.html`; // saved earlier in this file
  await page.goto(url);
  await page.bringToFront();
  const tabId = await tabIdOf(worker, url);
  const visits = (await byUrl(worker, url)).visits;
  await waitFor(async () => (await badge(worker, tabId)) === String((await byUrl(worker, url)).visits) && (await byUrl(worker, url)).visits >= visits);
  assert.notEqual(await badge(worker, tabId), "");
  await page.close();

  const bad = await context.newPage();
  await bad.goto("chrome://version");
  await bad.bringToFront();
  const badId = await tabIdOf(worker, "chrome://version/");
  const result = await worker.evaluate(() => self.__sheaf.saveActive());
  assert.equal(result.status, "unsaveable");
  await waitFor(async () => (await badge(worker, badId)) === "✕");
  // A late tab update or a write to the library must not wipe the mark early.
  await worker.evaluate(async (id) => {
    await self.__sheaf.icon.showFor(id, null);
    const rec = self.__sheaf.newRecord({ url: "https://unrelated.example.com/", name: "Unrelated", category: "Other", subcategory: "Resource", categorySource: "rules" }, Date.now());
    await self.__sheaf.store.put(rec);
    await self.__sheaf.store.remove([rec.key]);
  }, badId);
  await sleep(400);
  assert.equal(await badge(worker, badId), "✕");
  await waitFor(async () => (await badge(worker, badId)) === "", 4000);
  assert.equal(bad.isClosed(), false);
  await bad.close();
});

test("saving the only tab in a window keeps the window open", async () => {
  const { worker, serverUrl } = env;
  const url = `${serverUrl}/blog.html#/only-tab`;
  const { windowId, tabId } = await worker.evaluate(async (u) => {
    const w = await chrome.windows.create({ url: u });
    return { windowId: w.id, tabId: w.tabs[0].id };
  }, url);
  await waitFor(() => worker.evaluate(async (id) => (await chrome.tabs.get(id)).status === "complete", tabId));
  const result = await worker.evaluate((id) => self.__sheaf.saveActive({ tabId: id }), tabId);
  assert.equal(result.status, "saved");
  assert.equal(result.tab, "closed");
  const left = await waitFor(async () => {
    const tabs = await worker.evaluate((id) => chrome.tabs.query({ windowId: id }).catch(() => null), windowId);
    return tabs && tabs.every((t) => t.id !== tabId) ? tabs : null;
  });
  assert.equal(left.length, 1);
  assert.ok(await byUrl(worker, url));
  await worker.evaluate((id) => chrome.windows.remove(id), windowId);
});

test("a deleted page saved again comes back with its history and its tombstone goes", async () => {
  const { context, worker, serverUrl, extensionId } = env;
  const url = `${serverUrl}/blog.html?again=1`;
  const key = await worker.evaluate((u) => self.__sheaf.newRecord({ url: u }, 0).key, url);
  const stored = () => worker.evaluate((k) => self.__sheaf.store.get(k), key);
  const open = async () => {
    const page = await context.newPage();
    await page.goto(url);
    await page.bringToFront();
    return page;
  };
  assert.equal((await saveWithSignals(await open(), worker)).status, "saved");
  const first = await stored();
  const dev = await worker.evaluate(() => self.__sheaf.store.deviceId());
  assert.deepEqual(first.visitsBy, { [dev]: 1 });
  const visit = await open(); // coming back to a saved page is a visit, counted for this device
  const second = await waitFor(async () => { const r = await stored(); return r.visits === 2 ? r : null; });
  assert.deepEqual(second.visitsBy, { [dev]: 2 });
  assert.equal(second.editedAt, first.editedAt); // a visit is not an edit
  await visit.close();

  const library = await context.newPage();
  await library.goto(`chrome-extension://${extensionId}/library/library.html`);
  await library.waitForSelector("body[data-ready]");
  await library.locator("#search").fill("again=1");
  await library.locator("#thead .cb").click();
  await library.locator(".bulk .del").click();
  const gone = await waitFor(() => worker.evaluate((k) => self.__sheaf.store.getTombstone(k), key));
  assert.equal(await stored(), null);
  assert.equal(gone.record.visits, 2);
  await library.close();

  assert.equal((await saveWithSignals(await open(), worker)).status, "saved");
  const back = await stored();
  assert.deepEqual([back.savedAt, back.visits], [first.savedAt, 3]);
  assert.ok(back.editedAt > gone.deletedAt);
  assert.equal(await worker.evaluate((k) => self.__sheaf.store.getTombstone(k), key), null);
});

test("the 20th saved page writes the first backup without waiting a week", async () => {
  const { context, worker, serverUrl } = env;
  const have = (await allRecords(worker)).length;
  assert.equal((await worker.evaluate(() => self.__sheaf.store.getMeta())).lastBackupAt, null);
  await worker.evaluate(async (n) => {
    const recs = [];
    for (let i = 0; i < n; i++) {
      recs.push(self.__sheaf.newRecord({
        url: `https://first-backup${i}.example.com/`, name: `Page ${i}`,
        category: "Product", subcategory: "Productivity", categorySource: "rules",
      }, Date.now()));
    }
    await self.__sheaf.store.putMany(recs);
  }, 19 - have);
  const page = await context.newPage();
  await page.goto(`${serverUrl}/blog.html?first-backup=1`);
  await page.bringToFront();
  assert.equal((await saveWithSignals(page, worker)).status, "saved");
  const meta = await waitFor(async () => {
    const m = await worker.evaluate(() => self.__sheaf.store.getMeta());
    return m.lastBackupAt ? m : null;
  });
  assert.equal(meta.lastBackupCount, 20);
  assert.equal(meta.backups.length, 1);
  const [item] = await worker.evaluate((id) => chrome.downloads.search({ id }), meta.backups[0]);
  assert.equal(item.state, "complete");
  const alarms = await worker.evaluate(() => chrome.alarms.getAll());
  assert.deepEqual(alarms.map((a) => a.name), ["weekly-backup"]);
});
