import test from "node:test";
import assert from "node:assert/strict";
import { launch } from "./fixtures.mjs";

let env;
test.before(async () => {
  env = await launch();
});
test.after(async () => {
  await env.close();
});

const tabIdFor = (worker, url) =>
  worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
// `init` runs in the popup before its own script (used to fake the shortcut state).
const openPopup = async (tabId, init) => {
  const p = await env.context.newPage();
  if (init) await p.addInitScript(init);
  await p.goto(`chrome-extension://${env.extensionId}/popup/popup.html?tab=${tabId}`);
  await p.waitForSelector("[data-ready]");
  return p;
};

const text = async (popup, sel) => (await popup.innerText(sel)).replace(/\s+/g, " ").trim();

test("a page not saved yet: its name, where it lives, how it will be filed, one button, and the keys as keycaps", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/portfolio.html`;
  await page.goto(url);
  const popup = await openPopup(await tabIdFor(worker, url));
  assert.equal(await popup.innerText("#title"), await page.title());
  assert.equal(await popup.getAttribute("#title", "dir"), "auto"); // right-to-left titles read correctly
  assert.equal(await popup.innerText("#meta"), "127.0.0.1:" + new URL(serverUrl).port);
  assert.match(await text(popup, "#filed"), /^Will be filed under (Portfolio|Blog|Product|Service|Other) · \S/);
  assert.equal(await popup.locator("button").first().innerText(), "Save and close");
  assert.equal(await popup.innerText("#primary"), "Save and close");
  assert.equal(await text(popup, "#keys"), "or press Option / Alt + Shift + S");
  assert.deepEqual(await popup.locator("#keys kbd").allInnerTexts(), ["Option / Alt", "Shift", "S"]);
  assert.equal(await popup.innerText("#library"), "Open library ↗");
  assert.equal(await popup.evaluate(() => document.body.getBoundingClientRect().width), 300);
  assert.ok(await popup.evaluate(() => document.body.scrollWidth) <= 300, "nothing sticks out sideways");
  // the keys sit on one line under the button, inside the popup
  const [button, keys] = await Promise.all(["#primary", "#keys"].map((s) => popup.locator(s).boundingBox()));
  assert.ok(keys.y >= button.y + button.height && keys.height <= 24, `keys line is ${keys.height}px high`);
  // the filing shown is the one a save gives
  await worker.evaluate(async (id) => self.__sheaf.saveActive({ tabId: id }), await tabIdFor(worker, url));
  const saved = (await worker.evaluate(() => self.__sheaf.store.all())).find((r) => r.url === url);
  assert.equal(await text(popup, "#filed"), `Will be filed under ${saved.category} · ${saved.subcategory}`);
  await worker.evaluate(async (k) => self.__sheaf.store.remove([k]), saved.key);
});

test("a page that does not answer in time gets no category line, never a guess; the popup does not wait for it", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/blog.html?slow=1`;
  await page.goto(url);
  const tabId = await tabIdFor(worker, url);
  // the page's main thread is busy: nothing can be read from it for a while
  page.evaluate(() => { const end = Date.now() + 2500; while (Date.now() < end); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  const p = await context.newPage();
  const t0 = Date.now();
  await p.goto(`chrome-extension://${env.extensionId}/popup/popup.html?tab=${tabId}`);
  await p.waitForSelector("[data-painted]");
  assert.ok(Date.now() - t0 < 600, `the popup was up in ${Date.now() - t0} ms`);
  assert.equal(await p.innerText("#primary"), "Save and close");
  const button = await p.locator("#primary").boundingBox();
  await p.waitForSelector("[data-ready]");
  assert.equal(await text(p, "#filed"), "", "no category guessed from the title");
  assert.equal(await p.locator("#filed-dot").isVisible(), false);
  assert.deepEqual(await p.locator("#primary").boundingBox(), button, "nothing moved");
  await p.close();
  await page.close();
});

test("the popup's keycaps and dots are the size of the library's", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/portfolio.html?m9=size`;
  await page.goto(url);
  const popup = await openPopup(await tabIdFor(worker, url));
  const size = (sel) => popup.locator(sel).last().evaluate((n) => { const r = n.getBoundingClientRect(); return [r.width, r.height]; });
  assert.deepEqual(await size("#keys kbd"), [20, 20]);
  assert.deepEqual(await size("#filed-dot"), [6, 6]);
  assert.deepEqual(await size("#google-connect").then((s) => s[1]), 28);
  assert.deepEqual(await size("#primary"), [268, 40]);
  await popup.close();
});

test("saved page shows Saved · 1 visit, singular, its category, and a Close tab button", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/blog.html`;
  await page.goto(url);
  const tabId = await tabIdFor(worker, url);
  await worker.evaluate(async (u) => {
    const rec = self.__sheaf.newRecord({ url: u, name: "Blog", category: "Blog", subcategory: "Design", categorySource: "rules" }, Date.now());
    rec.visits = 1;
    await self.__sheaf.store.put(rec);
  }, url);
  let popup = await openPopup(tabId);
  assert.equal(await popup.innerText("#meta"), `127.0.0.1:${new URL(serverUrl).port} · Saved · 1 visit`);
  assert.equal(await text(popup, "#filed"), "Filed under Blog · Design");
  assert.equal(await popup.locator("#filed-dot").evaluate((n) => getComputedStyle(n).backgroundColor), "rgb(201, 138, 11)");
  assert.equal(await popup.innerText("#primary"), "Close tab");
  assert.equal(await popup.locator("#keys").isVisible(), false);
  await popup.close();
  await worker.evaluate(async (u) => {
    const all = await self.__sheaf.store.all();
    const r = all.find((x) => x.url === u);
    await self.__sheaf.store.put({ ...r, visits: 3 });
  }, url);
  popup = await openPopup(tabId);
  assert.match(await popup.innerText("#meta"), /· Saved · 3 visits$/);
});

test("unsaveable page shows message, no save button and no keys, and still the library link", async () => {
  const { context, worker } = env;
  const page = await context.newPage();
  await page.goto("chrome://version");
  const tabId = await tabIdFor(worker, "chrome://version/");
  const popup = await openPopup(tabId);
  assert.equal(await popup.innerText("#meta"), "This page can’t be saved");
  assert.equal(await popup.locator("#primary").count(), 0);
  assert.equal(await popup.locator("#keys").count(), 0);
  assert.equal(await popup.locator("#filed").isVisible(), false);
  assert.equal(await popup.innerText("#library"), "Open library ↗");
});

test("with no shortcut assigned the popup shows the built-in keys", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/portfolio.html?m9=unset`;
  await page.goto(url);
  const popup = await openPopup(await tabIdFor(worker, url), () => {
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "" }];
  });
  assert.equal(await popup.innerText("#primary"), "Save and close");
  assert.deepEqual(await popup.locator("#keys kbd").allInnerTexts(), ["Option / Alt", "Shift", "S"]);
});

test("a Mac reads the same Option / Alt keycaps; a changed key is shown as set", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/portfolio.html?m9=mac`;
  await page.goto(url);
  const tabId = await tabIdFor(worker, url);
  let popup = await openPopup(tabId, () => {
    Object.defineProperty(navigator, "userAgentData", { get: () => ({ platform: "macOS" }) });
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "⌥⇧S" }];
  });
  assert.deepEqual(await popup.locator("#keys kbd").allInnerTexts(), ["Option / Alt", "Shift", "S"]);
  await popup.close();
  popup = await openPopup(tabId, () => {
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "Ctrl+Shift+Y" }];
  });
  assert.equal(await text(popup, "#keys"), "or press Ctrl + Shift + Y");
});

test("the popup's button saves the page", async () => {
  const { context, worker, serverUrl } = env;
  const page = await context.newPage();
  const url = `${serverUrl}/portfolio.html?m9=press`;
  await page.goto(url);
  const popup = await openPopup(await tabIdFor(worker, url));
  // the worker saves "the active tab": bring the page to the front the way the real popup has it
  await page.bringToFront();
  await popup.evaluate(() => document.getElementById("primary").click()).catch(() => {});
  await popup.waitForEvent("close", { timeout: 5000 }).catch(() => {});
  const all = await worker.evaluate(() => self.__sheaf.store.all());
  assert.equal(all.filter((r) => r.url === url).length, 1);
});
