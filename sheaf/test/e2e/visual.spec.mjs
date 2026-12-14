// Layout behaviour from the visual pass (plan section 4): nothing moves when the
// page changes state, nothing scrolls sideways, and the phone layout stays usable.
import test from "node:test";
import assert from "node:assert/strict";
import { launch } from "./fixtures.mjs";
import { PRODUCT_NAME } from "../../lib/config.js";

let env;
test.before(async () => {
  env = await launch();
});
test.after(async () => {
  await env.close();
});

const sites = [
  ["https://www.figma.com/", "Figma", "Product", "Design tool", 400],
  ["https://www.nngroup.com/articles/", "NN/g", "Blog", "UX research", 37],
  ["https://rauno.me/", "Rauno Freiberg", "Portfolio", "Photographer", 18],
  ["https://example.org/studio", "Studio Example", "Service", "Agency", 2],
  ["https://example.com/a/really/long/path/that/keeps/going/and/going/through/many/segments/until/it/cannot/fit/index.html", "A long link", "Other", "Docs", 1],
  ["https://www.smashingmagazine.com/", "A Comprehensive And Extremely Thorough Field Guide To Designing Interfaces That Never Truncate Their Names Badly", "Blog", "Design", 5],
];
const seed = () => env.worker.evaluate(async (items) => {
  const t = Date.now();
  for (const [i, [url, name, category, subcategory, visits]] of items.entries()) {
    const rec = self.__sheaf.newRecord({ url, name, category, subcategory, categorySource: "rules" }, t - i * 1000);
    rec.visits = visits;
    await self.__sheaf.store.put(rec);
  }
}, sites);
const clear = () => env.worker.evaluate(async () => {
  await self.__sheaf.store.remove((await self.__sheaf.store.all()).map((r) => r.key));
});
const open = async (width = 1280, height = 800, init) => {
  const page = await env.context.newPage();
  if (init) await page.addInitScript(init);
  await page.setViewportSize({ width, height });
  await page.goto(`chrome-extension://${env.extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  await page.evaluate(() => document.fonts.ready);
  return page;
};
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
// x, y, width, height of every match, rounded to 1/100 px.
const boxes = (page, selectors) => page.evaluate((sels) => sels.flatMap((s) => [...document.querySelectorAll(s)].map((n) => {
  const r = n.getBoundingClientRect();
  return [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 100) / 100);
})), selectors);
const STILL = [".logo", ".search", "#import", "#export", ".tab", "#range", "#prev", "#next", "#thead", ".row.body", ".row.body .c-name", ".row.body .c-link a", ".row.body .cb"];

test("an empty library shows only the header row: no range, no arrows, no vermilion zero", async () => {
  await clear();
  const page = await open();
  assert.equal(await page.locator(".row.body").count(), 0);
  assert.equal(await page.locator("#tbody").evaluate((n) => n.children.length), 0);
  assert.equal(await page.locator("#range").isVisible(), false);
  assert.equal(await page.locator("#prev").isVisible(), false);
  assert.equal(await page.locator("#next").isVisible(), false);
  assert.equal(await page.locator("#range-bottom").isVisible(), false);
  const count = page.locator('.tab[data-tab="All"] .count');
  assert.equal(await count.innerText(), "0");
  assert.equal(await count.evaluate((n) => getComputedStyle(n).backgroundColor), "rgba(0, 0, 0, 0)");
  await page.close();
});

test("no sideways scroll from 1440 px down to a phone, in any state", async () => {
  await seed();
  for (const width of [1440, 1280, 1024, 900, 721, 720, 600, 390]) {
    const page = await open(width, 800);
    assert.equal(await sideways(page), 0, `plain at ${width}`);
    await page.locator("#export").click();
    assert.equal(await sideways(page), 0, `export menu open at ${width}`);
    const menu = await page.locator("#export-menu").boundingBox();
    assert.ok(menu.x >= 0 && menu.x + menu.width <= width, `export menu on screen at ${width}`);
    await page.keyboard.press("Escape");
    await page.locator(".row.body .cb").first().click();
    assert.equal(await sideways(page), 0, `one selected at ${width}`);
    await page.close();
  }
});

test("hovering, selecting, switching tabs and opening Export move nothing", async () => {
  const page = await open(1280, 800);
  const before = await boxes(page, STILL);

  await page.locator(".row.body .c-name").nth(1).hover();
  assert.deepEqual(await boxes(page, STILL), before, "row hover");
  await page.locator(".row.body .c-link a").nth(1).hover();
  assert.deepEqual(await boxes(page, STILL), before, "link hover");

  await page.locator("#export").click();
  assert.deepEqual(await boxes(page, STILL), before, "export menu open");
  await page.locator("#export").click();

  for (const i of [0, 2, 3]) await page.locator(".row.body .cb").nth(i).click();
  await page.mouse.move(2, 2);
  assert.deepEqual(await boxes(page, STILL), before, "three selected");
  await page.locator(".bulk .cancel").click();

  // Tabs: only x and width matter (the active tab is one pixel taller, by design).
  const xs = async () => (await boxes(page, [".tab", ".tab .label", ".tab .count", "#range", "#prev", "#next"])).map(([x, , w]) => [x, w]);
  const tabsBefore = await xs();
  for (const t of ["Portfolio", "Blog", "Product", "Service", "Other"]) {
    await page.locator(`.tab[data-tab="${t}"]`).click();
    const now = await xs();
    // the range text itself changes with the tab; everything else must hold still
    assert.deepEqual(now.slice(0, 18), tabsBefore.slice(0, 18), `tab ${t}`);
    assert.deepEqual(now.slice(-2), tabsBefore.slice(-2), `arrows with tab ${t}`);
  }
  await page.close();
});

test("editing a row keeps its text where it was", async () => {
  const page = await open(1280, 800);
  const row = page.locator('.row.body[data-key*="rauno.me"]');
  const textLeft = (sel) => row.locator(sel).evaluate((n) => {
    const ed = n.querySelector("input, select");
    if (ed) {
      const cs = getComputedStyle(ed);
      return ed.getBoundingClientRect().left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    }
    const r = document.createRange();
    r.selectNodeContents(n);
    return r.getBoundingClientRect().left;
  });
  const name = await textLeft(".c-name");
  const cat = await textLeft(".c-cat");
  const rows = await boxes(page, [".row.body"]);
  await row.hover();
  await row.locator(".pill .edit").click();
  assert.ok(Math.abs((await textLeft(".c-name")) - name) < 0.01, "name text");
  assert.ok(Math.abs((await textLeft(".c-cat")) - cat) < 0.01, "category text");
  assert.deepEqual(await boxes(page, [".row.body"]), rows);
  assert.equal(await row.locator(".edit-cat").evaluate((n) => getComputedStyle(n).appearance), "none");
  await page.keyboard.press("Escape");
  await page.close();
});

test("a delete notice does not move the tab row, and Undo is set apart from the count", async () => {
  const page = await open(1280, 800);
  const sel = [".tab", "#range", "#prev", "#next", "#thead"];
  const before = (await boxes(page, sel)).map(([, y, , h]) => [y, h]);
  const row = page.locator('.row.body[data-key*="example.org/studio"]');
  await row.hover();
  await row.locator(".pill .delete").click();
  await page.waitForSelector("#undo");
  await page.mouse.move(2, 2);
  assert.deepEqual((await boxes(page, sel)).map(([, y, , h]) => [y, h]), before);
  assert.equal(await page.locator("#notice").innerText(), "Deleted · Undo");
  assert.equal(await page.locator("#notice .sep").count(), 1);
  assert.match(await page.locator("#undo").evaluate((n) => getComputedStyle(n).textDecorationLine), /underline/);
  await page.locator("#undo").click();
  await page.waitForFunction(() => document.getElementById("notice").hidden);
  await page.close();
});

test("the Export menu drops down, and closes on Esc or a click elsewhere", async () => {
  const page = await open(1280, 800);
  const exp = page.locator("#export");
  await exp.click();
  const menu = page.locator("#export-menu");
  assert.equal(await menu.isVisible(), true);
  const [b, m] = [await exp.boundingBox(), await menu.boundingBox()];
  assert.ok(m.y >= b.y + b.height, "menu sits below the button");
  await page.keyboard.press("Escape");
  assert.equal(await menu.isVisible(), false);
  assert.equal(await exp.getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement.id), "export");

  await exp.click();
  assert.equal(await menu.isVisible(), true);
  await page.locator("#table").click({ position: { x: 300, y: 10 } });
  assert.equal(await menu.isVisible(), false);
  await page.close();
});

test("column headers are set in the interface face, never the link's monospace", async () => {
  const page = await open(1280, 800);
  const fonts = await page.locator("#thead .hcell").evaluateAll((ns) => ns.map((n) => getComputedStyle(n).fontFamily));
  assert.equal(fonts.length, 4);
  for (const f of fonts) assert.match(f, /^"?Instrument Sans/);
  await page.close();
});

test("the category keeps its words and separator as real text", async () => {
  const page = await open(1280, 800);
  const cat = page.locator('.row.body[data-key*="figma.com"] .c-cat');
  assert.equal(await cat.innerText(), "Product · Design tool");
  assert.equal(await cat.locator(".sep").count(), 1);
  await page.close();
});

test("the shortcut is shown as keycaps", async () => {
  const page = await open(1280, 800);
  assert.deepEqual(await page.locator("#shortcut-hint kbd").allInnerTexts(), ["Alt", "Shift", "S"]);
  await page.close();
});

test("the backup line is a switch, and the smarter-sorting offer sits beside it in the footer", async () => {
  const page = await open(1280, 800, () => {
    window.LanguageModel = { availability: async () => "downloadable" };
  });
  const toggle = page.locator("#backup-toggle");
  assert.equal(await toggle.getAttribute("role"), "switch");
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await page.waitForSelector("#settings #ai-prompt:not([hidden])");
  assert.equal(await page.locator("#tabrow #ai-prompt").count(), 0);
  assert.match(await page.locator("#ai-prompt").innerText(), /^Smarter sorting is available on this computer\. Turn on · Dismiss$/);
  assert.equal(await sideways(page), 0);
  await page.close();
});

test("on a long page the top bar and header row stay put, and the footer has its own arrows", async () => {
  await env.worker.evaluate(async () => {
    const t = Date.now() - 1e9;
    const recs = [];
    for (let i = 0; i < 60; i++) {
      recs.push(self.__sheaf.newRecord({ url: `https://bulk.example/${i}`, name: `Bulk ${i}`, category: "Other", subcategory: "Resource", categorySource: "rules" }, t - i));
    }
    await self.__sheaf.store.putMany(recs);
  });
  const page = await open(1280, 700);
  assert.equal(await page.locator("#range-bottom").innerText(), "1–50 of 66");
  await page.mouse.wheel(0, 1200);
  await page.waitForFunction(() => scrollY > 1000);
  const top = await page.locator("#topbar").boundingBox();
  const head = await page.locator("#thead").boundingBox();
  assert.equal(top.y, 0);
  assert.equal(head.y, top.height);

  await page.locator("#next-bottom").click();
  await page.waitForFunction(() => document.getElementById("range").textContent === "51–66 of 66");
  assert.equal(await page.locator("#range-bottom").innerText(), "51–66 of 66");
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.locator("#prev-bottom").click();
  await page.waitForFunction(() => document.getElementById("range").textContent === "1–50 of 66");
  await page.close();
  await env.worker.evaluate(async () => {
    const all = await self.__sheaf.store.all();
    await self.__sheaf.store.remove(all.filter((r) => r.url.startsWith("https://bulk.example/")).map((r) => r.key));
  });
});

test("the footer arrows stay away when everything fits on one page", async () => {
  const page = await open(1280, 800);
  assert.equal(await page.locator("#range").isVisible(), true);
  assert.equal(await page.locator("#range-bottom").isVisible(), false);
  assert.equal(await page.locator("#next-bottom").isVisible(), false);
  await page.close();
});

test("phone width: the link sits under the site, category and visits stay, a tap opens the row's actions", async () => {
  const page = await open(390, 844);
  const row = page.locator('.row.body[data-key*="figma.com"]');
  const [name, link, cat, visits] = await Promise.all([".c-name", ".c-link", ".c-cat", ".c-visits"].map((s) => row.locator(s).boundingBox()));
  assert.ok(link.y >= name.y + name.height - 1, "link is under the name");
  assert.ok(Math.abs(link.x - name.x) < 1, "link lines up with the name");
  for (const b of [name, link, cat, visits]) assert.ok(b.width > 0 && b.x >= 0 && b.x + b.width <= 390);
  assert.equal(await row.locator(".c-cat").innerText(), "Product · Design tool");
  assert.equal(await row.locator(".c-visits").innerText(), "400");

  // No hover on a phone: the actions wait for a tap.
  assert.equal(await row.locator(".pill").isVisible(), false);
  await row.locator(".c-name").click();
  await page.mouse.move(2, 2);
  assert.equal(await row.locator(".pill").isVisible(), true);
  const pill = await row.locator(".pill").boundingBox();
  assert.ok(pill.x >= 0 && pill.x + pill.width <= 390, "actions fit the screen");
  assert.equal(await sideways(page), 0);
  // The actions do not cover the row's own text.
  assert.ok(pill.y >= name.y + name.height);

  // A tap on another row moves them there; a second tap puts them away.
  const other = page.locator('.row.body[data-key*="nngroup.com/articles"]');
  await other.locator(".c-name").click();
  await page.mouse.move(2, 2);
  assert.equal(await row.locator(".pill").isVisible(), false);
  assert.equal(await other.locator(".pill").isVisible(), true);
  await other.locator(".c-name").click();
  await page.mouse.move(2, 2);
  assert.equal(await other.locator(".pill").isVisible(), false);

  await row.locator(".c-name").click();
  await row.locator(".pill .edit").click();
  assert.equal(await row.locator(".edit-name").isVisible(), true);
  await page.keyboard.press("Escape");

  // Every category tab can be reached and used.
  await page.locator('.tab[data-tab="Other"]').click();
  assert.equal(await page.locator('.tab[data-tab="Other"]').getAttribute("aria-pressed"), "true");
  const tab = await page.locator('.tab[data-tab="Other"]').boundingBox();
  assert.ok(tab.x >= 0 && tab.x + tab.width <= 390, "the active tab is scrolled into view");
  await page.close();
});

test("a tab keeps keyboard focus when it is pressed", async () => {
  const page = await open(1280, 800);
  await page.locator('.tab[data-tab="Blog"]').focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.locator('.tab[data-tab="Blog"]').getAttribute("aria-pressed"), "true");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), "Blog");
  await page.close();
});

test("popup carries the logo mark and the product name", async () => {
  const { context, worker, serverUrl, extensionId } = env;
  const site = await context.newPage();
  const url = `${serverUrl}/portfolio.html`;
  await site.goto(url);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html?tab=${tabId}`);
  await popup.waitForSelector("[data-ready]");
  assert.equal(await popup.innerText(".wordmark"), PRODUCT_NAME);
  assert.match(await popup.locator(".wordmark").evaluate((n) => getComputedStyle(n).fontFamily), /Instrument Serif/);
  assert.equal(await popup.locator("header svg").count(), 1);
  assert.equal(await popup.evaluate(() => document.body.scrollWidth <= 300), true);
  await popup.close();
  await site.close();
});
