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
  await page.locator(".edit-cat").focus();
  await page.locator(".edit-cat").selectOption("Other|Inspiration");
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
  // one write puts every page back, one removes the tombstones the delete left: never one per row
  assert.equal(await worker.evaluate(() => self.__writes), 2);
  await page.close();
});

test("the header hint shows Option / Alt, Shift, S on every computer, and keys chosen in Chrome as they are set", async () => {
  const builtIn = "Press Option / Alt + Shift + S on any tab to save it";
  const hint = async (page) => (await page.innerText("#shortcut-hint")).replace(/\s+/g, " ");
  let page = await openLibrary();
  assert.equal(await hint(page), builtIn);
  assert.deepEqual(await page.locator("#shortcut-hint kbd").allInnerTexts(), ["Option / Alt", "Shift", "S"]);
  await page.close();

  // a Mac reads the same words: its key says "option", a Windows key says "Alt"
  page = await openLibrary(() => {
    Object.defineProperty(navigator, "userAgentData", { get: () => ({ platform: "macOS" }) });
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "⌥⇧S" }];
  });
  assert.equal(await hint(page), builtIn);
  await page.close();

  page = await openLibrary(() => {
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "" }];
  });
  assert.equal(await hint(page), builtIn);
  await page.close();

  page = await openLibrary(() => {
    chrome.commands.getAll = async () => [{ name: "save-and-close", shortcut: "Ctrl+Shift+Y" }];
  });
  assert.deepEqual(await page.locator("#shortcut-hint kbd").allInnerTexts(), ["Ctrl", "Shift", "Y"]);
  await page.close();
});

test("the shortcut is on the page at every width: in the top bar where there is room, at the foot where there is not", async () => {
  const page = await openLibrary();
  await page.evaluate(() => document.fonts.ready);
  for (const [width, top] of [[1440, true], [1024, true], [960, true], [768, false], [390, false]]) {
    await page.setViewportSize({ width, height: 800 });
    const shown = await page.evaluate(() => [...document.querySelectorAll(".hint")].filter((n) => n.getClientRects().length).map((n) => {
      const r = n.getBoundingClientRect();
      return { id: n.id, text: n.innerText.replace(/\s+/g, " ").trim(), x: r.x, right: r.right, h: r.height, tops: new Set([...n.children].map((c) => Math.round(c.getBoundingClientRect().y + c.getBoundingClientRect().height / 2))).size };
    }));
    assert.equal(shown.length, 1, `shown once at ${width}`);
    const [hint] = shown;
    assert.equal(hint.id, top ? "shortcut-hint" : "shortcut-foot", `at ${width}`);
    assert.equal(hint.text, top ? "Press Option / Alt + Shift + S on any tab to save it" : "Save a tab: Option / Alt + Shift + S");
    assert.ok(hint.x >= 0 && hint.right <= width && hint.tops === 1, `whole and on one line at ${width}`);
    if (top) {
      // clear of the search box and of Import
      const [search, imp] = await Promise.all([".search", "#import"].map((s) => page.locator(s).boundingBox()));
      assert.ok(hint.x >= search.x + search.width + 16 && hint.right <= imp.x, `beside the search box at ${width}`);
      // the plus signs have room on both sides
      const gaps = await page.evaluate(() => { const k = [...document.querySelectorAll("#shortcut-hint > *")].map((n) => n.getBoundingClientRect()); return k.slice(1).map((r, i) => Math.round(r.x - k[i].right)); });
      assert.ok(gaps.every((g) => g >= 4), `gaps ${gaps}`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  }
  await page.close();
});

test("the footer names the weekly file for what it is, a spare copy in Downloads, and says when it was last written", async () => {
  const { worker } = env;
  const setMeta = (patch) => worker.evaluate((p) => self.__sheaf.store.setMeta(p), patch);
  const footer = (page, re) => page.waitForFunction(
    (src) => new RegExp(src).test(document.getElementById("backup-toggle").textContent), re.source);
  await setMeta({ lastBackupAt: null, backupFailedAt: null, backupSkippedAt: null });
  const page = await openLibrary();
  await footer(page, /^Weekly spare copy in Downloads: on · first one in 1 day$/);

  await setMeta({ backupFailedAt: Date.now() });
  await footer(page, /^Weekly spare copy in Downloads: on · the last one failed$/);

  const result = await worker.evaluate(() => self.__sheaf.backupNow());
  assert.equal(result.status, "done");
  const when = await page.evaluate(() => new Date().toLocaleDateString(undefined, { day: "numeric", month: "short" }));
  await footer(page, new RegExp(`^Weekly spare copy in Downloads: on · last written ${when}$`));

  await page.locator("#backup-toggle").click();
  await footer(page, /^Weekly spare copy in Downloads: off$/);
  await page.locator("#backup-toggle").click();
  await footer(page, /^Weekly spare copy in Downloads: on · last written/);
  // nothing on the page can be read as "my sites are only backed up once a week"
  assert.doesNotMatch(await page.locator("body").innerText(), /backup/i);
  // only the part a press changes is underlined, and the status is never broken in two
  const marks = await page.locator("#backup-toggle").evaluate((n) => [getComputedStyle(n).textDecorationLine, n.querySelector(".state").textContent, getComputedStyle(n.querySelector(".state")).textDecorationLine, getComputedStyle(n.querySelector(".status")).whiteSpace]);
  assert.deepEqual(marks, ["none", "on", "underline", "nowrap"]);
  await page.setViewportSize({ width: 390, height: 844 });
  const lines = await page.locator("#backup-toggle").evaluate((n) => { const top = (c) => { const r = document.createRange(); r.selectNodeContents(c); return [...r.getClientRects()].map((x) => Math.round(x.top)); }; return { name: top(n.firstChild), status: [...new Set(top(n.querySelector(".status")))] }; });
  assert.equal(lines.status.length, 1, "the status is on one line");
  assert.ok(lines.status[0] > lines.name[0], "on a line of its own under the name on a phone");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  await page.close();
});

const importFile = (page, name, text) =>
  page.locator("#import-file").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text, "utf8") });
const notice = (page, re) => page.waitForFunction(
  (src) => new RegExp(src).test(document.getElementById("notice").textContent), re.source);

test("a spreadsheet edited by hand imports with its categories, and says what it skipped", async () => {
  const { worker } = env;
  const page = await openLibrary();
  await importFile(page, "links.csv", [
    "Visits;Link;Site;Category;Subcategory",
    "8;sheet-one.example.com/a;Sheet One;Blog;AI",
    "2;https://sheet-two.example.com/;Sheet Two;service;Consulting",
    ";not a link;Broken;;",
  ].join("\r\n"));
  await notice(page, /^Imported 2 new · 0 updated · skipped 1$/);
  const recs = await allRecords(worker);
  const one = recs.find((r) => r.key === "https://sheet-one.example.com/a");
  assert.deepEqual([one.name, one.category, one.subcategory, one.visits], ["Sheet One", "Blog", "AI", 8]);
  const two = recs.find((r) => r.key === "https://sheet-two.example.com/");
  assert.deepEqual([two.category, two.subcategory], ["Service", "Consulting"]);

  await importFile(page, "links.csv", "Site;Link\r\nSheet One;sheet-one.example.com/a\r\n");
  await notice(page, /^Imported 0 new · 0 updated$/);

  await importFile(page, "notes.csv", "hello,world\r\nfoo,bar\r\n");
  await notice(page, /^No links found in that file$/);
  await importFile(page, "broken.json", '{"records": [');
  await notice(page, /^Couldn't read that file$/);
  await page.close();
});

test("a storage failure is reported as what it is: import, delete", async () => {
  const { worker } = env;
  const page = await openLibrary();
  const before = (await allRecords(worker)).length;
  const failOnce = (method) => page.evaluate((m) => {
    const real = chrome.storage.local[m].bind(chrome.storage.local);
    chrome.storage.local[m] = () => {
      chrome.storage.local[m] = real;
      return Promise.reject(new Error("disk full"));
    };
  }, method);

  await failOnce("set");
  await importFile(page, "links.csv", "Site,Link\r\nNever,https://never-saved.example.com/\r\n");
  await notice(page, /^Couldn't save the import$/);
  assert.equal((await allRecords(worker)).length, before);

  await failOnce("remove");
  await page.locator('.row.body[data-key$="sheet-one.example.com/a"]').hover();
  await page.locator('.row.body[data-key$="sheet-one.example.com/a"] .pill .delete').click();
  await notice(page, /^Couldn't delete$/);
  assert.equal(await page.locator("#undo").count(), 0);
  assert.equal(await page.locator('.row.body[data-key$="sheet-one.example.com/a"]').count(), 1);
  assert.equal((await allRecords(worker)).length, before);
  await page.close();
});

test("Export offers the backup file first and the spreadsheet has every column", async () => {
  const page = await openLibrary();
  await page.locator("#export").click();
  assert.deepEqual(await page.locator("#export-menu button").allInnerTexts(), ["Spare copy (JSON)", "Spreadsheet (CSV)"]);
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-csv").click()]);
  assert.match(download.suggestedFilename(), /^sheaf-export-\d{4}-\d\d-\d\d\.csv$/);
  const fs = await import("node:fs");
  const text = fs.readFileSync(await download.path(), "utf8");
  assert.equal(text.split("\r\n")[0], "name,url,category,subcategory,visits,saved_at,category_source,last_visited_at,updated_at");
  assert.equal(text.trim().split("\r\n").length - 1, (await allRecords(env.worker)).length);
  await page.close();
});

// --- S1: editing behaves like a spreadsheet cell ---------------------------------
const editRows = ["a", "b", "c"].map((x) => ({
  url: `https://edit-${x}.example.com/`, name: `Edit ${x.toUpperCase()}`,
  category: "Blog", subcategory: "Design", categorySource: "rules",
}));
const rowSel = (x) => `.row.body[data-key="https://edit-${x}.example.com/"]`;
const openEditing = async (x) => {
  await seed(env.worker, editRows);
  const page = await openLibrary();
  await page.locator("#search").fill("edit-");
  await page.evaluate(() => {
    window.__writes = 0;
    chrome.storage.onChanged.addListener((c) => { if (Object.keys(c).some((k) => k.startsWith("page:"))) window.__writes++; });
  });
  await startEdit(page, x);
  return page;
};
const startEdit = async (page, x) => {
  await page.locator(rowSel(x)).hover();
  await page.locator(`${rowSel(x)} .pill .edit`).click();
  await page.locator(`${rowSel(x)} .edit-name`).waitFor();
};
const stored = async (x) => (await allRecords(env.worker)).find((r) => r.key === `https://edit-${x}.example.com/`);
const settled = (page) => page.waitForTimeout(400);

test("clicking away from an edit saves it and leaves edit mode", async () => {
  const page = await openEditing("a");
  await page.locator(".edit-name").fill("Renamed by blur");
  await page.locator("#product-name").click();
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await page.locator(rowSel("a")).getByText("Renamed by blur").waitFor();
  await settled(page);
  assert.equal((await stored("a")).name, "Renamed by blur");
  assert.equal(await page.evaluate(() => window.__writes), 1);
  await page.close();
});

test("picking a category saves at once, together with the typed name", async () => {
  const page = await openEditing("a");
  await page.locator(".edit-name").fill("Picked");
  await page.locator(".edit-cat").focus();
  await page.locator(".edit-cat").selectOption("Product|AI tool");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await settled(page);
  const rec = await stored("a");
  assert.deepEqual([rec.name, rec.category, rec.subcategory, rec.categorySource], ["Picked", "Product", "AI tool", "user"]);
  assert.equal(await page.evaluate(() => window.__writes), 1);
  await page.close();
});

test("Enter saves exactly once and Esc writes nothing", async () => {
  const page = await openEditing("b");
  await page.locator(".edit-name").fill("Entered");
  await page.locator(".edit-name").press("Enter");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await settled(page);
  assert.equal((await stored("b")).name, "Entered");
  assert.equal(await page.evaluate(() => window.__writes), 1);
  // Focus stays on the row, so the keyboard can carry on from there.
  assert.equal(await page.evaluate(() => document.activeElement.closest(".row")?.dataset.key), "https://edit-b.example.com/");

  await startEdit(page, "b");
  await page.locator(".edit-name").fill("Escaped");
  await page.locator(".edit-name").press("Escape");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await settled(page);
  assert.equal((await stored("b")).name, "Entered");
  assert.equal(await page.evaluate(() => window.__writes), 1);
  await page.close();
});

test("leaving an edit without changing anything writes nothing", async () => {
  const page = await openEditing("c");
  const before = await stored("c");
  await page.locator("#product-name").click();
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await settled(page);
  assert.deepEqual(await stored("c"), before);
  assert.equal(await page.evaluate(() => window.__writes), 0);
  await page.close();
});

test("the category list can be walked with the arrow keys before Enter saves", async () => {
  const page = await openEditing("c");
  await page.locator(".edit-cat").focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.locator(".edit-cat").count(), 1);
  assert.equal(await page.locator(".edit-cat").inputValue(), "Blog|Engineering");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".edit-cat") === null);
  await settled(page);
  assert.equal((await stored("c")).subcategory, "Engineering");
  assert.equal(await page.evaluate(() => window.__writes), 1);
  await page.close();
});

test("a slow click on another row while editing saves the edit and still does its job", async () => {
  const page = await openEditing("a");
  await page.locator(".edit-name").fill("Kept");
  // Delete on row C: press, hold while the save lands, release.
  await page.locator(rowSel("c")).hover();
  const del = await page.locator(`${rowSel("c")} .pill .delete`).boundingBox();
  await page.mouse.move(del.x + del.width / 2, del.y + del.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(350);
  await page.mouse.up();
  await page.waitForFunction((sel) => !document.querySelector(sel), rowSel("c"));
  assert.equal((await stored("a")).name, "Kept");
  assert.equal(await stored("c"), undefined);
  await page.locator("#undo").click();
  await page.waitForSelector(rowSel("c"));

  // Edit on row B while row A is being edited: A is saved, B opens and keeps what is typed.
  await startEdit(page, "a");
  await page.locator(".edit-name").fill("Kept again");
  await page.locator(rowSel("b")).hover();
  const edit = await page.locator(`${rowSel("b")} .pill .edit`).boundingBox();
  await page.mouse.move(edit.x + edit.width / 2, edit.y + edit.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(350);
  await page.mouse.up();
  await page.locator(`${rowSel("b")} .edit-name`).waitFor();
  await page.keyboard.type(" typed");
  await settled(page);
  assert.equal((await stored("a")).name, "Kept again");
  assert.equal(await page.locator(".edit-name").count(), 1);
  assert.match(await page.locator(`${rowSel("b")} .edit-name`).inputValue(), / typed$/);
  assert.equal(await page.evaluate(() => document.activeElement.className), "edit-name");
  await page.locator(".edit-name").press("Escape");
  await page.close();
});

test("a notice timing out does not throw away what is being typed", async () => {
  const page = await openEditing("a");
  await page.locator(".edit-name").press("Escape");
  await importFile(page, "notes.csv", "hello,world\r\n"); // a notice that expires in 5 s
  await notice(page, /^No links found/);
  await startEdit(page, "a");
  await page.locator(".edit-name").fill("Still typing");
  await page.waitForFunction(() => document.getElementById("notice").hidden, null, { timeout: 8000 });
  assert.equal(await page.locator(".edit-name").inputValue(), "Still typing");
  assert.equal(await page.evaluate(() => document.activeElement.className), "edit-name");
  assert.equal(await page.evaluate(() => window.__writes), 0);
  await page.locator(".edit-name").press("Enter");
  await settled(page);
  assert.equal((await stored("a")).name, "Still typing");
  await page.close();
});

// --- S7 / S8: sorting and searching ------------------------------------------------
const names = (page) => page.locator(".row.body .c-name").allInnerTexts();
const headers = (page) => page.locator("#thead .hcell").allInnerTexts();

test("a third click on a sorted header goes back to newest first", async () => {
  await seed(env.worker, editRows.map((r, i) => ({ ...r, visits: [5, 9, 1][i] })));
  const page = await openLibrary();
  await page.locator("#search").fill("edit-");
  const newestFirst = await names(page);
  assert.deepEqual(newestFirst, ["Edit A", "Edit B", "Edit C"]);

  const site = page.locator("#thead .c-name .hcell");
  await site.click();
  assert.deepEqual(await headers(page), ["Site ↑", "Link", "Category", "Visits"]);
  await site.click();
  assert.deepEqual(await headers(page), ["Site ↓", "Link", "Category", "Visits"]);
  assert.deepEqual(await names(page), ["Edit C", "Edit B", "Edit A"]);
  await site.click();
  assert.deepEqual(await headers(page), ["Site", "Link", "Category", "Visits"]);
  assert.deepEqual(await names(page), newestFirst);

  const visits = page.locator("#thead .c-visits .hcell");
  await visits.click();
  assert.deepEqual(await names(page), ["Edit B", "Edit A", "Edit C"]);
  await visits.click();
  assert.deepEqual(await names(page), ["Edit C", "Edit A", "Edit B"]);
  await visits.click();
  assert.deepEqual(await headers(page), ["Site", "Link", "Category", "Visits"]);
  assert.deepEqual(await names(page), newestFirst);
  await page.close();
});

test("hovering a row tells when it was saved", async () => {
  const page = await openLibrary();
  await page.locator("#search").fill("edit-a");
  const savedAt = (await stored("a")).savedAt;
  const expected = await page.evaluate((t) => "Saved " + new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }), savedAt);
  assert.equal(await page.locator(rowSel("a")).getAttribute("title"), expected);
  await page.close();
});

test("a search with no results says so in plain text, and Esc clears the search", async () => {
  const page = await openLibrary();
  assert.equal(await page.locator(".nomatch").count(), 0);
  const query = '<img src=x onerror="window.__xss=1"> zzz';
  await page.locator("#search").fill(query);
  assert.equal(await page.locator(".row.body").count(), 0);
  assert.equal(await page.locator("#table .nomatch").innerText(), `No saved sites match “${query}”`);
  assert.equal(await page.locator(".nomatch img").count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);

  await page.locator("#search").press("Escape");
  assert.equal(await page.locator("#search").inputValue(), "");
  assert.equal(await page.locator(".nomatch").count(), 0);
  assert.ok((await page.locator(".row.body").count()) > 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), "search");

  // An empty tab without a search stays empty: no hint.
  await page.locator("#search").fill("edit-");
  await page.locator('.tab[data-tab="Portfolio"]').click();
  assert.equal(await page.locator(".row.body").count(), 0);
  assert.equal(await page.locator(".nomatch").innerText(), "No Portfolio sites match “edit-”");
  await page.locator("#search").press("Escape");
  await page.close();
});

// --- S11 / S12: accessibility and other languages ------------------------------------
test("the sorted column announces its direction", async () => {
  const page = await openLibrary();
  const sorts = () => page.locator('#thead [role="columnheader"]').evaluateAll((ns) => ns.map((n) => n.getAttribute("aria-sort")));
  assert.deepEqual(await sorts(), ["none", "none", "none", "none"]);
  await page.locator("#thead .c-name .hcell").click();
  assert.deepEqual(await sorts(), ["ascending", "none", "none", "none"]);
  await page.locator("#thead .c-name .hcell").click();
  assert.deepEqual(await sorts(), ["descending", "none", "none", "none"]);
  await page.close();
});

test("Import and Export are buttons, and Export says whether its menu is open", async () => {
  const page = await openLibrary();
  assert.equal(await page.locator("#import").evaluate((n) => n.tagName), "BUTTON");
  const exp = page.locator("#export");
  assert.equal(await exp.evaluate((n) => n.tagName), "BUTTON");
  assert.equal(await exp.getAttribute("aria-controls"), "export-menu");
  assert.equal(await exp.getAttribute("aria-expanded"), "false");
  await exp.focus();
  await page.keyboard.press("Enter");
  assert.equal(await exp.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator("#export-menu").isVisible(), true);
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-json").click()]);
  assert.match(download.suggestedFilename(), /\.json$/);
  assert.equal(await exp.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#export-menu").isVisible(), false);
  await page.close();
});

test("each row has one tab stop for its link, and the category filters are plain toggle buttons", async () => {
  const page = await openLibrary();
  await page.locator("#search").fill("edit-a");
  await page.locator(`${rowSel("a")} .cb`).focus();
  const stops = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => {
      const a = document.activeElement;
      return a.closest(".row.body") ? (a.closest(".c-link") ? "link" : a.className) : "outside";
    }));
  }
  assert.deepEqual(stops, ["link", "copy", "edit", "delete", "outside", "outside"]);

  assert.equal(await page.locator('[role="tab"], [role="tablist"]').count(), 0);
  assert.equal(await page.locator("#tabs").getAttribute("role"), "group");
  assert.equal(await page.locator('.tab[data-tab="All"]').getAttribute("aria-pressed"), "true");
  await page.locator('.tab[data-tab="Blog"]').click();
  assert.equal(await page.locator('.tab[data-tab="All"]').getAttribute("aria-pressed"), "false");
  assert.equal(await page.locator('.tab[data-tab="Blog"]').getAttribute("aria-pressed"), "true");
  await page.close();
});

test("right-to-left names and non-English links read correctly", async () => {
  await seed(env.worker, [{
    url: "https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D9%82%D8%A7%D9%87%D8%B1%D8%A9", name: "القاهرة - ويكيبيديا",
    category: "Other", subcategory: "Resource", categorySource: "rules",
  }]);
  const page = await openLibrary();
  await page.locator("#search").fill("القاهرة");
  const row = page.locator(".row.body");
  assert.equal(await row.count(), 1);
  assert.equal(await row.locator(".c-name").getAttribute("dir"), "auto");
  assert.equal(await row.locator(".c-name").evaluate((n) => getComputedStyle(n).direction), "rtl");
  assert.equal(await row.locator(".c-link a").innerText(), "ar.wikipedia.org/wiki/القاهرة");
  assert.match(await row.locator(".c-link a").getAttribute("href"), /%D8%A7%D9%84/);
  await row.hover();
  await row.locator(".pill .edit").click();
  assert.equal(await page.locator(".edit-name").getAttribute("dir"), "auto");
  await page.locator(".edit-name").press("Escape");
  await page.close();
});

// --- repairs after review --------------------------------------------------------
const active = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a === document.body ? "body" : `${a.closest("[data-key]")?.dataset.key.match(/edit-(\w)/)?.[1] ?? a.closest("[id]")?.id}:${a.className || a.tagName.toLowerCase()}`;
});

test("Tab moves from the name to the category list without closing the editor", async () => {
  const page = await openEditing("b");
  await page.locator(".edit-name").fill("Tabbed");
  await page.keyboard.press("Tab");
  assert.equal(await active(page), "b:edit-cat");
  assert.equal(await page.locator(".row.editing").count(), 1);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await active(page), "b:edit-name");
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowDown");
  const picked = (await page.locator(".edit-cat").inputValue()).split("|")[1];
  assert.notEqual(picked, (await stored("b")).subcategory);
  // Tab out of the row saves both, and focus carries on to the next row
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await settled(page);
  assert.equal(await active(page), "c:cb");
  const rec = await stored("b");
  assert.deepEqual([rec.name, rec.subcategory], ["Tabbed", picked]);
  assert.equal(await page.evaluate(() => window.__writes), 1);
  await page.close();
});

test("Shift+Tab out of an edit saves it and keeps focus on the row", async () => {
  const page = await openEditing("b");
  await page.locator(".edit-name").fill("Back-tabbed");
  await page.keyboard.press("Shift+Tab");
  await page.waitForFunction(() => document.querySelector(".edit-name") === null);
  await settled(page);
  assert.equal(await active(page), "b:cb");
  assert.equal((await stored("b")).name, "Back-tabbed");
  await page.close();
});

test("keyboard focus stays put after the header checkbox, a sort header and a row's Delete", async () => {
  await seed(env.worker, editRows);
  const page = await openLibrary();
  await page.locator("#search").fill("edit-");
  await page.locator("#thead .cb").focus();
  await page.keyboard.press("Space");
  assert.equal(await page.locator(".bulk").count(), 1);
  assert.equal(await active(page), "thead:cb");
  await page.keyboard.press("Space");
  assert.equal(await active(page), "thead:cb");

  await page.locator("#thead .c-name .hcell").focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.closest(".c-name") && document.activeElement.className), "hcell sorted");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => !!document.activeElement.closest("#thead .c-name")), true);

  // rows are a, b, c (newest first): deleting b hands focus to the row that takes its place
  await page.locator(`${rowSel("b")} .cb`).focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  assert.equal(await active(page), "b:delete");
  await page.keyboard.press("Enter");
  await page.waitForFunction((sel) => !document.querySelector(sel), rowSel("b"));
  assert.equal(await active(page), "c:cb");
  await page.locator("#undo").click();
  await page.waitForFunction((sel) => !!document.querySelector(sel), rowSel("b"));
  await page.close();
});

test("a search that matches under another tab does not claim nothing matches", async () => {
  await seed(env.worker, editRows);
  const page = await openLibrary();
  await page.locator('.tab[data-tab="Portfolio"]').click();
  await page.locator("#search").fill("edit-a");
  assert.equal(await page.locator('.tab[data-tab="All"] .count').innerText(), "1");
  assert.equal(await page.locator(".nomatch").innerText(), "No Portfolio sites match “edit-a”");
  await page.locator("#search").fill("zzzz-nothing");
  assert.equal(await page.locator(".nomatch").innerText(), "No saved sites match “zzzz-nothing”");
  await page.close();
});

test("a name and a category changed in the exported spreadsheet come back in", async () => {
  await seed(env.worker, editRows);
  const page = await openLibrary();
  await page.locator("#export").click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-csv").click()]);
  const fs = await import("node:fs");
  const csv = fs.readFileSync(await download.path(), "utf8");
  assert.ok(csv.includes("Edit A,https://edit-a.example.com/,Blog,Design,"));
  const total = (await allRecords(env.worker)).length;
  await importFile(page, "edited.csv", csv.replace("Edit A,https://edit-a.example.com/,Blog,Design,", "Edit A renamed,https://edit-a.example.com/,Product,AI tool,"));
  await notice(page, /^Imported 0 new · 1 updated$/);
  const rec = await stored("a");
  assert.deepEqual([rec.name, rec.category, rec.subcategory, rec.categorySource], ["Edit A renamed", "Product", "AI tool", "user"]);
  assert.equal((await allRecords(env.worker)).length, total);
  assert.equal(await page.locator(`${rowSel("a")} .c-name`).innerText(), "Edit A renamed");
  await page.close();
});

test("pages saved under the older key form are found again, and their own export does not duplicate them", async () => {
  const { worker } = env;
  // exactly as the version before hash routes and ref= were part of the key stored them
  await worker.evaluate(async () => {
    const mk = (url, key, visits) => ({ ...self.__sheaf.newRecord({ url, name: "Old " + key, category: "Product", subcategory: "Dev tool", categorySource: "user" }, Date.now()), key, visits });
    await self.__sheaf.store.putMany([
      mk("https://old.example.com/repo?ref=producthunt", "https://old.example.com/repo", 9),
      mk("https://old.example.com/app#/projects/alpha", "https://old.example.com/app", 4),
    ]);
  });
  assert.equal(await worker.evaluate(() => self.__sheaf.rekeyStored()), 2);
  const old = (await allRecords(worker)).filter((r) => r.url.includes("old.example.com"));
  assert.deepEqual(old.map((r) => [r.key, r.visits]).sort(), [
    ["https://old.example.com/app#/projects/alpha", 4], ["https://old.example.com/repo?ref=producthunt", 9],
  ]);

  const total = (await allRecords(worker)).length;
  const page = await openLibrary();
  await page.locator("#export").click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export-json").click()]);
  const fs = await import("node:fs");
  await importFile(page, "backup.json", fs.readFileSync(await download.path(), "utf8"));
  await notice(page, /^Imported 0 new · 0 updated$/);
  assert.equal((await allRecords(worker)).length, total);
  await page.close();
});

test("an empty library: plain search prompt, and nothing to tick", async () => {
  const { worker } = env;
  const all = await allRecords(worker);
  await worker.evaluate(async () => self.__sheaf.store.remove((await self.__sheaf.store.all()).map((r) => r.key)));
  const page = await openLibrary();
  assert.equal(await page.locator("#search").getAttribute("placeholder"), "Search saved sites");
  assert.equal(await page.locator("#thead .cb").isDisabled(), true);
  await worker.evaluate((recs) => self.__sheaf.store.putMany(recs), all);
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length > 0);
  assert.match(await page.locator("#search").getAttribute("placeholder"), /^Search \d+ saved sites$/);
  assert.equal(await page.locator("#thead .cb").isDisabled(), false);
  await page.close();
});

test("deleting leaves tombstones, Undo removes them, and a page saved again outranks its delete", async () => {
  const { worker } = env;
  const urls = ["https://tomb1.example.com/", "https://tomb2.example.com/"];
  await worker.evaluate(async (list) => {
    const dev = await self.__sheaf.store.deviceId();
    await self.__sheaf.store.putMany(list.map((url, i) => self.__sheaf.newRecord({
      url, name: `Tomb ${i + 1}`, category: "Product", subcategory: "Productivity", categorySource: "rules",
    }, Date.now() - 50000 - i, dev)));
  }, urls);
  const tombs = () => worker.evaluate(async () => (await self.__sheaf.store.tombstones()).filter((t) => t.key.includes("tomb")));
  const page = await openLibrary();
  await page.locator("#search").fill("tomb");
  await page.locator("#thead .cb").click();
  await page.locator(".bulk .del").click();
  await page.waitForFunction(() => document.getElementById("notice").textContent.startsWith("2 deleted"));
  let gone = await tombs();
  assert.deepEqual(gone.map((t) => t.key).sort(), urls);
  assert.ok(gone.every((t) => t.record?.name.startsWith("Tomb") && t.deletedAt > t.record.editedAt));

  await page.locator("#undo").click();
  await page.waitForFunction(() => document.getElementById("range").textContent === "1–2 of 2");
  assert.deepEqual(await tombs(), []);
  const back = (await allRecords(worker)).filter((r) => r.key.includes("tomb"));
  assert.equal(back.length, 2);
  assert.ok(back.every((r) => r.editedAt > gone[0].deletedAt));

  await page.close();
});

test("a library saved by the earlier version is upgraded in place and still shows every count", async () => {
  const { worker } = env;
  const key = "https://v1-era.example.com/";
  await worker.evaluate((k) => chrome.storage.local.set({ ["page:" + k]: {
    key: k, url: k, name: "From version one", category: "Blog", subcategory: "Design", categorySource: "user",
    visits: 41, savedAt: 1700000000000, lastVisitedAt: 1700000500000, updatedAt: 1700000500000,
  } }), key);
  const out = await worker.evaluate(() => self.__sheaf.migrateStored());
  assert.ok(out.upgraded >= 1);
  const rec = await worker.evaluate((k) => self.__sheaf.store.get(k), key);
  assert.deepEqual([rec.visits, rec.savedAt, rec.lastVisitedAt, rec.editedAt, rec.categorySource], [41, 1700000000000, 1700000500000, 1700000000000, "user"]);
  assert.deepEqual(rec.visitsBy, { base: 41 });
  assert.equal((await worker.evaluate(() => self.__sheaf.store.getMeta())).schemaVersion, 2);
  assert.equal((await worker.evaluate(() => self.__sheaf.migrateStored())).upgraded, 0);
  const page = await openLibrary();
  await page.locator("#search").fill("version one");
  assert.match(await page.locator(".row.body").first().innerText(), /From version one[\s\S]*41/);
  await page.close();
});
