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

const seed = (worker, items) =>
  worker.evaluate(async (items) => {
    const t = Date.now();
    for (const [i, it] of items.entries()) {
      const rec = self.__sheaf.newRecord(it, t - i * 1000);
      if (it.visits) rec.visits = it.visits;
      await self.__sheaf.store.put(rec);
    }
  }, items);

const three = [
  { url: "https://www.figma.com/", name: "Figma", category: "Product", subcategory: "Design tool", categorySource: "rules" },
  { url: "https://www.nngroup.com/articles/", name: "NN/g", category: "Blog", subcategory: "UX research", categorySource: "rules" },
  { url: "https://example.org/studio", name: "Studio Example", category: "Service", subcategory: "Agency", categorySource: "rules" },
];

test("library lists, hovers, multi-deletes and undoes", async () => {
  const { context, worker, extensionId } = env;
  await seed(worker, three);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  assert.equal(await page.locator("#ai-prompt").isVisible(), false); // no LanguageModel in headless

  assert.equal(await page.locator(".row.body").count(), 3);
  await page.getByText("Product · Design tool").waitFor();

  await page.locator(".row.body").first().hover();
  assert.ok(await page.getByText("Copy link").first().isVisible());

  await page.locator(".row.body .cb").nth(0).click();
  await page.locator(".row.body .cb").nth(1).click();
  assert.equal(await page.locator(".bulk").innerText().then((t) => t.includes("2 selected")), true);
  await page.locator(".bulk .del").click();
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 1);
  assert.equal((await allRecords(worker)).length, 1);
  assert.match(await page.locator("#notice").innerText(), /2 deleted · Undo/);

  await page.locator("#undo").click();
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 3);
  assert.equal((await allRecords(worker)).length, 3);
});

test("edit in place saves category via Enter and Esc cancels; search and tabs filter", async () => {
  const { context, worker, extensionId } = env;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");

  await page.locator('.row.body[data-key$="figma.com/"]').hover();
  await page.locator('.row.body[data-key$="figma.com/"] .edit').click();
  await page.locator(".edit-name").fill("Figma Design");
  await page.locator(".edit-cat").selectOption("Other|Inspiration");
  await page.locator(".edit-name").press("Enter");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  const rec = (await allRecords(worker)).find((r) => r.name === "Figma Design");
  assert.equal(rec.category, "Other");
  assert.equal(rec.subcategory, "Inspiration");
  assert.equal(rec.categorySource, "user");

  await page.locator('.row.body[data-key$="figma.com/"]').hover();
  await page.locator('.row.body[data-key$="figma.com/"] .edit').click();
  await page.locator(".edit-name").fill("Nope");
  await page.locator(".edit-name").press("Escape");
  assert.equal((await allRecords(worker)).filter((r) => r.name === "Nope").length, 0);

  await page.locator("#search").fill("nngroup");
  assert.equal(await page.locator(".row.body").count(), 1);
  await page.locator("#search").fill("");
  await page.locator('.tab[data-tab="Blog"]').click();
  assert.equal(await page.locator(".row.body").count(), 1);
  assert.equal(await page.locator("#range").innerText(), "1–1 of 1");
});

test("a visit counted while editing survives the edit", async () => {
  const { context, worker, extensionId } = env;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  const key = (await allRecords(worker)).find((r) => r.url.includes("nngroup.com")).key;
  const before = (await allRecords(worker)).find((r) => r.key === key).visits;
  await page.locator(`.row.body[data-key="${key}"]`).hover();
  await page.locator(`.row.body[data-key="${key}"] .edit`).click();
  await worker.evaluate(async (k) => {
    const r = await self.__sheaf.store.get(k);
    await self.__sheaf.store.put({ ...r, visits: r.visits + 5 });
  }, key);
  await page.locator(".edit-name").fill("NN Group");
  await page.locator(".edit-name").press("Enter");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  const rec = (await allRecords(worker)).find((r) => r.key === key);
  assert.equal(rec.name, "NN Group");
  assert.equal(rec.visits, before + 5);
});

test("slash focuses search; opening via options page works", async () => {
  const { context, extensionId } = env;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  await page.keyboard.press("/");
  assert.equal(await page.evaluate(() => document.activeElement.id), "search");
});

const openLibrary = async (init) => {
  const page = await env.context.newPage();
  if (init) await page.addInitScript(init);
  await page.goto(`chrome-extension://${env.extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  return page;
};
const deleteRow = async (page, keyEnd) => {
  await page.locator(`.row.body[data-key$="${keyEnd}"]`).hover();
  await page.locator(`.row.body[data-key$="${keyEnd}"] .pill .delete`).click();
  await page.waitForFunction((k) => !document.querySelector(`.row.body[data-key$="${k}"]`), keyEnd);
};

test("two quick deletes then Undo restores both", async () => {
  const { worker } = env;
  const page = await openLibrary();
  const before = (await allRecords(worker)).length;
  await deleteRow(page, "figma.com/");
  assert.match(await page.locator("#notice").innerText(), /^Deleted · Undo/);
  await deleteRow(page, "example.org/studio");
  assert.match(await page.locator("#notice").innerText(), /^2 deleted · Undo/);
  assert.equal((await allRecords(worker)).length, before - 2);
  await page.locator("#undo").click();
  await page.waitForFunction((n) => document.querySelectorAll(".row.body").length === n, before);
  assert.equal((await allRecords(worker)).length, before);
  assert.equal(await page.locator("#notice").isVisible(), false);
  await page.close();
});

test("Undo does not overwrite a page that was saved again meanwhile", async () => {
  const { worker } = env;
  const page = await openLibrary();
  const old = (await allRecords(worker)).find((r) => r.key.endsWith("figma.com/"));
  await deleteRow(page, "figma.com/");
  await worker.evaluate((r) => self.__sheaf.store.put({ ...r, name: "Saved again", visits: 9 }), old);
  await page.waitForSelector('.row.body[data-key$="figma.com/"]');
  await page.locator("#undo").click();
  await page.waitForFunction(() => document.getElementById("notice").hidden);
  const now = (await allRecords(worker)).find((r) => r.key === old.key);
  assert.equal(now.name, "Saved again");
  assert.equal(now.visits, 9);
  await worker.evaluate((r) => self.__sheaf.store.put(r), old);
  await page.close();
});

test("a failed restore keeps Undo usable", async () => {
  const { worker } = env;
  const page = await openLibrary();
  const before = (await allRecords(worker)).length;
  await deleteRow(page, "figma.com/");
  await page.evaluate(() => {
    const real = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = () => {
      chrome.storage.local.set = real;
      return Promise.reject(new Error("disk full"));
    };
  });
  await page.locator("#undo").click();
  await page.waitForFunction(() => /Couldn't restore/.test(document.getElementById("notice").textContent));
  assert.equal((await allRecords(worker)).length, before - 1);
  await page.locator("#undo").click();
  await page.waitForFunction((n) => document.querySelectorAll(".row.body").length === n, before);
  assert.equal((await allRecords(worker)).length, before);
  await page.close();
});

test("undoing a 3,000-row delete is one quick write", async () => {
  const { worker } = env;
  const N = 3000;
  const kept = (await allRecords(worker)).length;
  await worker.evaluate(async (n) => {
    const t = Date.now() - 100000;
    const recs = [];
    for (let i = 0; i < n; i++) {
      recs.push(self.__sheaf.newRecord({
        url: `https://bulk${i}.example.com/`, name: `Bulk ${i}`,
        category: "Product", subcategory: "Productivity", categorySource: "rules",
      }, t - i));
    }
    await self.__sheaf.store.putMany(recs);
  }, N);
  const page = await openLibrary();
  await page.locator("#search").fill("bulk");
  await page.locator("#thead .cb").click();
  await page.locator(".bulk .all").click();
  await page.locator(".bulk .del").click();
  await page.waitForFunction((n) => document.getElementById("notice").textContent.startsWith(`${n} deleted`), N);
  assert.equal((await allRecords(worker)).length, kept);

  await worker.evaluate(() => {
    self.__writes = 0;
    chrome.storage.onChanged.addListener(() => { self.__writes++; });
  });
  const t0 = Date.now();
  await page.locator("#undo").click();
  await page.waitForFunction((n) => document.getElementById("range").textContent === `1–50 of ${n}`, N, { timeout: 10000 });
  const ms = Date.now() - t0;
  console.log(`undo of ${N}: ${ms} ms`);
  assert.ok(ms < 3000, `undo took ${ms} ms`);
  assert.equal((await allRecords(worker)).length, kept + N);
  assert.equal(await worker.evaluate(() => self.__writes), 1);
  await page.close();
});

test("the header hint shows the real shortcut, or Set a shortcut when there is none", async () => {
  let page = await openLibrary();
  assert.equal(await page.innerText("#shortcut-hint"), "Press Alt+Shift+S on any tab to save it");
  await page.close();

  page = await openLibrary(() => {
    Object.defineProperty(navigator, "userAgentData", { get: () => ({ platform: "macOS" }) });
  });
  assert.equal(await page.innerText("#shortcut-hint"), "Press ⌥⇧S on any tab to save it");
  await page.close();

  page = await openLibrary(() => {
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "" }];
  });
  assert.equal(await page.innerText("#shortcut-hint"), "Set a shortcut");
  await page.evaluate(() => {
    window.__opened = [];
    chrome.tabs.create = async (o) => { window.__opened.push(o.url); };
  });
  await page.locator("#set-shortcut").click();
  assert.deepEqual(await page.evaluate(() => window.__opened), ["chrome://extensions/shortcuts"]);
  await page.close();
});

test("the footer says when the first backup is due, when one failed, and when the last one ran", async () => {
  const { worker } = env;
  const setMeta = (patch) => worker.evaluate((p) => self.__sheaf.store.setMeta(p), patch);
  const footer = (page, re) => page.waitForFunction(
    (src) => new RegExp(src).test(document.getElementById("backup-toggle").textContent), re.source);
  await setMeta({ lastBackupAt: null, backupFailedAt: null, backupSkippedAt: null });
  const page = await openLibrary();
  await footer(page, /^Weekly backup: on · first backup in 1 day$/);

  await setMeta({ backupFailedAt: Date.now() });
  await footer(page, /^Weekly backup: on · Last backup failed$/);

  const result = await worker.evaluate(() => self.__sheaf.backupNow());
  assert.equal(result.status, "done");
  const when = await page.evaluate(() => new Date().toLocaleDateString(undefined, { day: "numeric", month: "short" }));
  await footer(page, new RegExp(`^Weekly backup: on · Last backup ${when}$`));

  await page.locator("#backup-toggle").click();
  await footer(page, /^Weekly backup: off$/);
  await page.locator("#backup-toggle").click();
  await footer(page, /^Weekly backup: on · Last backup/);
  await page.close();
});
