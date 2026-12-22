// What the user sees of the Google sync: one line under the library's top bar, and one
// line at the foot of the toolbar popup.
// The real worker and the real library page, with Google replaced by the in-memory fake.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { launch, allRecords } from "./fixtures.mjs";
import { createFakeGoogle } from "../fake-google.js";
import { toSheet } from "../../lib/sheet-rows.js";
import { PRODUCT_NAME } from "../../lib/config.js";

// Set SHEAF_SHOTS to a folder to keep a picture of every state at both widths.
const SHOTS = process.env.SHEAF_SHOTS || "";
const TITLE = `${PRODUCT_NAME} library`;

let env;
test.before(async () => {
  env = await launch();
  await env.worker.evaluate(`self.__fake = (${createFakeGoogle.toString()})(); self.__sheaf.useGoogle(self.__fake.transport); true`);
  // Two doors a test can hold shut: Google's sign-in window and Google's answers.
  await env.worker.evaluate(() => {
    const { fetch, identity } = self.__fake.transport;
    self.__gate = { signIn: null, fetch: null };
    self.__sheaf.useGoogle({
      fetch: async (...a) => { await self.__gate.fetch; return fetch(...a); },
      identity: { ...identity, launchWebAuthFlow: async (d) => { if (d.interactive) await self.__gate.signIn; return identity.launchWebAuthFlow(d); } },
    });
  });
});
test.after(async () => {
  await env.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const w = (fn, arg) => env.worker.evaluate(fn, arg);
const hold = (door) => w((d) => { self.__gate[d] = new Promise((r) => { self.__gate[`open-${d}`] = r; }); }, door);
const release = (door) => w((d) => { self.__gate[`open-${d}`]?.(); self.__gate[d] = null; }, door);
const seed = (n, prefix = "here") => w(async ([count, p]) => {
  const t = Date.now() - 86400000;
  const recs = [];
  for (let i = 0; i < count; i++) recs.push(self.__sheaf.newRecord({ url: `https://${p}.example/${i}`, name: `${p} ${i}`, category: "Blog", subcategory: "Design", categorySource: "rules" }, t - i * 1000));
  await self.__sheaf.store.putMany(recs);
  return recs;
}, [n, prefix]);
// Back to a fresh install: not connected, nothing saved, no sheet in the fake Drive.
async function reset() {
  await release("signIn");
  await release("fetch");
  await w(async () => {
    await self.__sheaf.sync.disconnect();
    await self.__sheaf.sync.settled();
    const s = self.__sheaf.store;
    await s.remove((await s.all()).map((r) => r.key));
    await s.removeTombstones((await s.tombstones()).map((t) => t.key));
    self.__fake.files.clear();
    Object.assign(self.__fake.state, { offline: false, silentWorks: true, userCancels: false, failures: [] });
  });
}
async function open(width = 1440, height = 800) {
  const page = await env.context.newPage();
  await page.setViewportSize({ width, height });
  await page.goto(`chrome-extension://${env.extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  await page.evaluate(() => document.fonts.ready);
  await arm(page);
  return page;
}
// The line as it reads: its words in order, without the parts that are not shown.
const arm = (page) => page.evaluate(() => {
  window.__line = () => {
    const out = [];
    const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) out.push(c.textContent); else if (c.getClientRects().length) walk(c); } };
    const root = document.getElementById("sync");
    if (!root.hidden) walk(root);
    return out.join(" ").replace(/\s+/g, " ").trim();
  };
});
// The quiet words after the status; the longer ones are left out of a narrow window.
const LOCAL = "Your sites are kept on this computer only\\. Connect to keep them in your (own Google Sheet, on every device|Google Sheet)\\.";
const LIVE = " (Every save, edit and delete goes to your sheet within seconds|Saves and deletes sync in seconds)";
const NOT_CONNECTED = new RegExp(`^Connect Google ${LOCAL}$`);
const SYNCED = new RegExp(`^Synced with Google · just now${LIVE} Open sheet · Disconnect$`);
const line = (page) => page.evaluate(() => window.__line());
const waitLine = (page, re, ms = 5000) => page.waitForFunction((src) => new RegExp(src).test(window.__line()), re.source, { timeout: ms })
  .catch(async (e) => { throw new Error(`the line reads "${await line(page)}", waited for ${re} (${String(e.message).split("\n")[0]})`); });
const notice = (page) => page.locator("#notice").innerText();
// Nothing new is said in the notice area (the sentence from connecting may still be up).
const quiet = async (page, why) => assert.equal(await page.locator("#notice").innerText(), "", why);
// The sentence the line says after connecting stays up for some seconds. News about the
// sync itself replaces it at once; this sends such news (a status, then the true one again).
const hush = () => w(async () => {
  const s = await self.__sheaf.sync.status();
  await chrome.runtime.sendMessage({ type: "sync-changed", status: { ...s, state: "offline" } }).catch(() => {});
  await chrome.runtime.sendMessage({ type: "sync-changed", status: s }).catch(() => {});
});
const connected = async (page) => {
  await waitLine(page, / Open sheet · Disconnect$/);
  if (!/^Synced with Google/.test(await line(page))) await hush();
  await waitLine(page, SYNCED);
};
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const boxes = (page, selectors) => page.evaluate((sels) => sels.flatMap((s) => [...document.querySelectorAll(s)].filter((n) => n.getClientRects().length).map((n) => {
  const r = n.getBoundingClientRect();
  return [s, ...[r.x, r.y, r.width, r.height].map((v) => Math.round(v * 100) / 100)];
})), selectors);
const sheetFile = () => w(() => self.__fake.sheets().filter((f) => !f.trashed).map((f) => f.id)[0]);
const syncNow = () => w(async () => { await self.__sheaf.sync.syncNow(); return self.__sheaf.sync.status(); });
async function connect(page) {
  await page.locator("#sync button", { hasText: "Connect Google" }).click();
  await connected(page);
}
// A sheet another computer made earlier, holding `n` pages this one does not have.
async function sheetFromElsewhere(n) {
  const theirs = await w(([count]) => {
    const t = Date.now() - 2 * 86400000;
    return Array.from({ length: count }, (_, i) => self.__sheaf.newRecord({ url: `https://elsewhere.example/${i}`, name: `Elsewhere ${i}`, category: "Product", subcategory: "Productivity", categorySource: "rules" }, t - i * 1000, "otherdevice1"));
  }, [n]);
  const rows = toSheet({ records: theirs, tombstones: [] });
  await w(([title, r]) => { self.__fake.addSheet(title, { Library: r.library, Sync: r.sync }, "2026-01-01T00:00:00Z"); }, [TITLE, rows]);
}
// Deletes made on another computer, as they arrive through the sheet's Sync tab.
async function deleteElsewhere(keys) {
  const { sync } = toSheet({ records: [], tombstones: keys.map((key) => ({ key, deletedAt: Date.now() + 1000, record: null })) });
  await w(async ([rows]) => { const [f] = self.__fake.sheets().filter((x) => !x.trashed); self.__fake.rows(f.id, "Sync").push(...rows); }, [sync.slice(1)]);
}

// Each state of the line, and how to get the worker into it.
const STATES = {
  "not-connected": { want: NOT_CONNECTED, go: async () => {} },
  connecting: {
    want: /^Connect Google Connecting…$/,
    go: async (page) => { await hold("signIn"); await page.locator("#sync button").click(); },
    leave: async (page) => { await release("signIn"); await connected(page); },
  },
  synced: { want: SYNCED, go: async () => {} },
  syncing: {
    want: /^Syncing… Open sheet · Disconnect$/,
    go: async () => { await hold("fetch"); await w(() => { self.__sheaf.sync.syncNow(); }); },
    leave: async (page) => { await release("fetch"); await waitLine(page, /^Synced with Google/); },
  },
  offline: {
    want: /^Not synced yet · will retry Open sheet · Disconnect$/,
    go: async () => { await w(() => { self.__fake.state.offline = true; }); await syncNow(); },
    leave: async (page) => { await w(() => { self.__fake.state.offline = false; }); await syncNow(); await waitLine(page, /^Synced with Google/); },
  },
  reconnect: {
    want: /^Reconnect Google Google needs you to sign in again Open sheet · Disconnect$/,
    go: async () => { await w(() => { self.__fake.state.silentWorks = false; self.__fake.expireTokens(); }); await w(() => self.__sheaf.sync.auth.renewNow()); await syncNow(); },
    leave: async (page) => { await w(() => { self.__fake.state.silentWorks = true; }); await page.locator("#sync button", { hasText: "Reconnect Google" }).click(); await connected(page); },
  },
};

test("not connected: the line sits under the top bar with one solid button, Connect Google, and says where the sites are kept", async () => {
  await reset();
  await seed(3);
  for (const width of [1440, 1024, 768, 390]) {
    const page = await open(width);
    assert.match(await line(page), NOT_CONNECTED);
    assert.equal(await page.locator("#sync button").count(), 1);
    assert.equal(await page.locator("#sync a").count(), 0);
    // at the top: under the top bar, above the tabs, on screen without scrolling
    const [top, bar, tabs, button] = await Promise.all(["#topbar", "#syncbar", "#tabrow", "#sync button"].map((s) => page.locator(s).boundingBox()));
    assert.ok(bar.y >= top.y + top.height - 1 && bar.y + bar.height <= tabs.y, `between the top bar and the tabs at ${width}`);
    assert.ok(button.y + button.height < 320, `in sight at ${width}`);
    assert.equal(await page.locator("#settings #sync, #settings button:has-text('Google')").count(), 0, "not in the footer any more");
    // a proper button: solid ink, a real size, not an underlined word
    const look = await page.locator("#sync button").evaluate((n) => { const s = getComputedStyle(n); return [s.backgroundColor, s.color, s.textDecorationLine]; });
    assert.deepEqual(look, ["rgb(28, 27, 24)", "rgb(251, 250, 246)", "none"]);
    assert.ok(button.height >= 32 && button.width >= 120, `the button is ${button.width}x${button.height} at ${width}`);
    // the reason to connect is spelled out where there is room for it
    assert.equal(/on every device\.$/.test(await line(page)), width > 900, `the longer words at ${width}`);
    assert.equal(await page.locator("#syncbar").getAttribute("aria-label"), "Google");
    assert.equal(await sideways(page), 0);
    await page.close();
  }
  // nothing has been asked of Google
  assert.equal(await w(() => self.__fake.state.calls.length + self.__fake.state.windows + self.__fake.state.silentAttempts), 0);
  // the connection test page is linked from nowhere
  const page = await open();
  assert.equal(await page.locator('a[href*="test.html"]').count(), 0);
  await page.close();
});

test("the first connect on a computer with saved sites: Connecting…, then one sentence in the line about what came and went, then synced", async () => {
  await reset();
  await seed(3);
  await sheetFromElsewhere(2);
  const page = await open();
  await hold("signIn");
  const where = await page.locator("#sync button").boundingBox();
  const wordsAt = await page.locator("#sync-note").evaluate((n) => n.getBoundingClientRect().x);
  await page.locator("#sync button").click();
  await waitLine(page, /^Connect Google Connecting…$/);
  assert.equal(await page.locator("#sync-status").innerText(), "Connecting…");
  // the button keeps its place under the pointer and the words stay beside it; it cannot be pressed twice
  assert.deepEqual(await page.locator("#sync button").boundingBox(), where);
  assert.equal(await page.locator("#sync-dot").evaluate((n) => n.getBoundingClientRect().x), wordsAt, "the words start where they did");
  assert.equal(await page.locator("#sync button").getAttribute("aria-disabled"), "true");
  assert.equal(await page.evaluate(() => document.activeElement.id), "sync-act", "the keyboard stays on it");
  assert.equal(await page.locator("#sync a").count(), 0);
  const windows = await w(() => self.__fake.state.windows);
  await page.locator("#sync button").click({ force: true });
  await sleep(150);
  assert.equal(await w(() => self.__fake.state.windows), windows, "a second press opens no second window");
  await release("signIn");
  await waitLine(page, /^Added 2 sites from Google and sent 3 of yours\. Open sheet · Disconnect$/);
  assert.equal(await page.locator("#sync-status").innerText(), "Added 2 sites from Google and sent 3 of yours.");
  await quiet(page, "it is said in the line, not beside the tabs");
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 5);
  assert.equal(await page.locator(".row.body .c-name", { hasText: "Elsewhere 1" }).count(), 1);

  const openLink = page.locator("#sync a");
  assert.equal(await openLink.innerText(), "Open sheet");
  assert.equal(await openLink.getAttribute("href"), `https://docs.google.com/spreadsheets/d/${await sheetFile()}/edit`);
  assert.equal(await openLink.getAttribute("target"), "_blank");
  assert.equal(await page.locator("#sync button").innerText(), "Disconnect");
  // the library as it was is kept, so the merge can be undone
  assert.equal((await w(() => self.__sheaf.store.getSnapshot("before-sync"))).records.length, 3);
  // after its ten seconds the sentence gives way to the usual words
  await waitLine(page, SYNCED, 13000);
  await page.close();
});

test("a second computer with nothing saved gets the library and no sentence about merging", async () => {
  await reset();
  await sheetFromElsewhere(4);
  const page = await open();
  await connect(page);
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 4);
  assert.equal(await page.locator("#notice").isVisible(), false);
  assert.match(await line(page), SYNCED);
  await page.close();
});

test("Syncing… shows for a sync that takes a while, and a quick one changes nothing on screen", async () => {
  await reset();
  await seed(2);
  const page = await open();
  await connect(page);
  await page.evaluate(() => {
    window.__seen = [];
    new MutationObserver(() => window.__seen.push(document.getElementById("sync-status").textContent)).observe(document.getElementById("sync"), { childList: true, subtree: true, characterData: true });
  });
  for (let i = 0; i < 3; i++) await syncNow();
  await sleep(300);
  assert.ok(!(await page.evaluate(() => window.__seen)).includes("Syncing…"), "a quick sync does not flash");

  await STATES.syncing.go(page);
  await waitLine(page, STATES.syncing.want);
  await STATES.syncing.leave(page);
  assert.match(await line(page), SYNCED);
  await page.close();
});

test("offline is not an error: Not synced yet · will retry, saving goes on, and it recovers by itself", async () => {
  await reset();
  await seed(2);
  const page = await open();
  await connect(page);
  await STATES.offline.go(page);
  await waitLine(page, STATES.offline.want);
  await quiet(page, "no notice, no dialog");
  await seed(1, "offline");
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 3);
  // Google busy reads the same
  await w(() => { self.__fake.state.offline = false; self.__fake.failNext(503, { times: 20 }); });
  await syncNow();
  assert.match(await line(page), STATES.offline.want);
  await w(() => { self.__fake.state.failures.length = 0; });
  await syncNow();
  await waitLine(page, /^Synced with Google · just now/);
  await page.close();
});

test("an expired sign-in asks once, quietly: Reconnect Google", async () => {
  await reset();
  await seed(2);
  const page = await open();
  await connect(page);
  const windows = await w(() => self.__fake.state.windows);
  await STATES.reconnect.go(page);
  await waitLine(page, STATES.reconnect.want);
  assert.equal(await w(() => self.__fake.state.windows), windows, "no window opened by itself");
  await quiet(page);
  await STATES.reconnect.leave(page);
  assert.equal(await w(() => self.__fake.state.windows), windows + 1);
  await sleep(300);
  await quiet(page);
  assert.equal((await w(() => self.__sheaf.sync.status())).joined, null, "reconnecting is not a first merge");
  await page.close();
});

test("a cancelled or failed sign-in goes back to Connect Google with a few words beside it, gone when it is pressed again", async () => {
  await reset();
  await seed(2);
  const page = await open();
  await w(() => { self.__fake.state.userCancels = true; });
  const where = await page.locator("#sync button").boundingBox();
  await page.locator("#sync button").click();
  await waitLine(page, /^Connect Google Sign-in was cancelled$/);
  await quiet(page);
  assert.deepEqual(await page.locator("#sync button").boundingBox(), where, "the control stays under the pointer");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Connect Google");
  assert.equal((await w(() => self.__sheaf.sync.status())).connected, false);

  // pressed again straight away: the old words do not sit beside "Connecting…"
  await hold("signIn");
  await page.locator("#sync button").click();
  await waitLine(page, /^Connect Google Connecting…$/);
  await release("signIn");
  await waitLine(page, /^Connect Google Sign-in was cancelled$/);

  await w(() => { self.__fake.state.userCancels = false; self.__fake.state.offline = true; });
  await page.locator("#sync button").click();
  await waitLine(page, /^Connect Google Couldn't reach Google$/);
  // and the words leave by themselves
  await waitLine(page, NOT_CONNECTED, 9000);
  await page.close();
});

test("Disconnect asks nothing, deletes nothing, and says both copies were kept", async () => {
  await reset();
  await seed(4);
  const page = await open();
  await connect(page);
  const id = await sheetFile();
  page.on("dialog", () => assert.fail("no dialog"));
  await page.locator("#sync button", { hasText: "Disconnect" }).click();
  await waitLine(page, /^Connect Google Disconnected\. Your sheet and library were both kept\.$/);
  await quiet(page);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Connect Google");
  assert.equal((await allRecords(env.worker)).length, 4);
  assert.equal(await page.locator(".row.body").count(), 4);
  assert.equal(await w((f) => self.__fake.shown(f, "Library").length, id), 5);
  assert.equal(await w((f) => self.__fake.files.get(f).trashed === true, id), false);
  await page.close();
});

test("a merge that would remove most of the library waits, and says so", async () => {
  await reset();
  const recs = await seed(14);
  const page = await open();
  await connect(page);
  await deleteElsewhere(recs.slice(0, 12).map((r) => r.key));
  await syncNow();
  await waitLine(page, /^Go ahead Sync paused · it would remove 12 of 14 sites Disconnect$/);
  assert.equal(await page.locator(".row.body").count(), 14);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await sideways(page), 0, `paused at ${width}`);
    const ends = await page.evaluate(() => [...document.querySelectorAll("#sync-status, #sync button")].map((n) => n.getBoundingClientRect().right));
    assert.ok(ends.every((right) => right <= width), `paused at ${width}: nothing cut off`);
    if (SHOTS) await page.locator("#syncbar").screenshot({ path: path.join(SHOTS, `${width}-paused-line.png`) });
  }
  await page.locator("#sync button", { hasText: "Go ahead" }).click();
  await waitLine(page, /^Synced with Google · just now/);
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 2);
  await page.close();
});

test("keyboard: Tab reaches the control, Enter works, focus stays on the line and the ring matches the others", async () => {
  await reset();
  await seed(2);
  const page = await open();
  const focusText = () => page.evaluate(() => document.activeElement.textContent);
  // straight after the top bar's own controls, before the tabs
  await page.locator("#export").focus();
  await page.keyboard.press("Tab");
  assert.equal(await focusText(), "Connect Google");
  const ring = (sel) => page.locator(sel).evaluate((n) => { const s = getComputedStyle(n); return [s.outlineStyle, s.outlineWidth, s.outlineColor, s.outlineOffset, s.borderRadius]; });
  // the button wears the page's usual ring, following its own corners
  assert.deepEqual(await ring("#sync button"), ["solid", "2px", "rgb(201, 58, 34)", "2px", "8px"]);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), "All", "then the tabs");
  await page.keyboard.press("Shift+Tab");
  // the quiet links: the same ring, drawn close so it stays clear of the dot between them
  const close = ["solid", "2px", "rgb(201, 58, 34)", "1px", "4px"];

  await page.keyboard.press("Enter");
  await connected(page);
  assert.equal(await focusText(), "Open sheet");
  assert.deepEqual(await ring("#sync a"), close);
  const gaps = await page.evaluate(() => {
    const a = document.getElementById("sync-open").getBoundingClientRect();
    const dots = [...document.querySelectorAll("#sync-links .sep")].map((n) => { const r = document.createRange(); r.setStart(n.firstChild, 1); r.setEnd(n.firstChild, 2); return r.getBoundingClientRect(); });
    return dots.map((d) => (d.right <= a.left ? a.left - d.right : d.left - a.right));
  });
  for (const g of gaps) assert.ok(g >= 3, `the ring (3 px out) would touch a dot ${g}px away`);
  await page.keyboard.press("Tab");
  assert.equal(await focusText(), "Disconnect");
  assert.deepEqual(await ring("#sync button"), close);
  // a sync that lands does not take the focus away
  await STATES.offline.go(page);
  await waitLine(page, STATES.offline.want);
  assert.equal(await focusText(), "Disconnect");
  await STATES.offline.leave(page);
  assert.equal(await focusText(), "Disconnect");
  await page.keyboard.press("Enter");
  await waitLine(page, /^Connect Google/);
  assert.equal(await focusText(), "Connect Google");
  await page.close();
});

// WCAG relative luminance and contrast.
const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const rgb = (s) => s.match(/\d+/g).slice(0, 3).map(Number);

test("every state at 1440 and 390 px: nothing else moves, no sideways scroll, readable, big enough to tap", async () => {
  await reset();
  await seed(60); // enough for the footer's own page arrows to be on screen
  const OTHERS = [".logo", ".search", "#import", "#export", "#syncbar", ".tab", "#range", "#prev", "#next", "#table", "#thead", ".row.body", "#backup-toggle", "#pager-bottom", "#range-bottom", "#prev-bottom", "#next-bottom"];
  for (const width of [1440, 390]) {
    await w(async () => { await self.__sheaf.sync.disconnect(); });
    const page = await open(width, 844);
    const paper = rgb(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
    let still = null;
    const check = async (name) => {
      const { want } = STATES[name];
      await waitLine(page, want);
      await page.mouse.move(2, 2);
      const at = `${name} at ${width}`;
      assert.equal(await sideways(page), 0, `sideways scroll: ${at}`);
      const now = await boxes(page, OTHERS);
      assert.equal(now.filter((b) => b[0] === "#prev-bottom").length, 1);
      still ??= now;
      assert.deepEqual(now, still, `something moved: ${at}`);
      const parts = await page.evaluate(() => [...document.querySelectorAll("#sync-status, #sync time, #sync-note span, #sync button, #sync a")].filter((n) => n.getClientRects().length && n.textContent).map((n) => {
        const r = n.getBoundingClientRect();
        const s = getComputedStyle(n);
        const solid = n.classList.contains("btn");
        return { tag: n.tagName, text: n.textContent, x: r.x, right: r.right, h: r.height, color: s.color, on: solid ? s.backgroundColor : "", solid, underline: s.textDecorationLine };
      }));
      assert.ok(parts.length > 0);
      for (const p of parts) {
        assert.ok(p.x >= 0 && p.right <= width, `${p.text} is cut off: ${at}`);
        const ground = p.solid ? rgb(p.on) : paper;
        assert.ok(contrast(rgb(p.color), ground) >= 4.5, `${p.text} is too faint (${contrast(rgb(p.color), ground).toFixed(2)}): ${at}`);
        const pressable = p.tag === "BUTTON" || p.tag === "A";
        // not by colour alone: what can be pressed is a button with its own outline, or underlined
        assert.equal(p.underline.includes("underline"), pressable && !p.solid, `${p.text}: ${at}`);
        if (pressable && width <= 720) assert.ok(p.h >= 40, `${p.text} is ${p.h}px high: ${at}`);
      }
      if (width <= 720) {
        // tap targets do not overlap each other or the backup switch
        const hit = await page.evaluate(() => [...document.querySelectorAll("#backup-toggle, #sync button, #sync a")].map((n) => { const r = n.getBoundingClientRect(); return [r.x, r.y, r.right, r.bottom]; }));
        for (let i = 0; i < hit.length; i++) for (let j = i + 1; j < hit.length; j++) {
          const [a, b] = [hit[i], hit[j]];
          assert.ok(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1], `targets ${i} and ${j} overlap: ${at}`);
        }
      }
      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS, `${width}-${name}.png`) });
        await page.locator("#syncbar").screenshot({ path: path.join(SHOTS, `${width}-${name}-line.png`) });
      }
    };
    await check("not-connected");
    await STATES.connecting.go(page);
    await check("connecting");
    await STATES.connecting.leave(page);
    await check("synced");
    for (const name of ["syncing", "offline", "reconnect"]) {
      await STATES[name].go(page);
      await check(name);
      await STATES[name].leave(page);
      await check("synced");
    }
    await page.close();
  }
});

test("in a narrow window with the smarter-sorting offer up, the footer's arrows stay put while the line changes and wraps", async () => {
  await reset();
  await seed(60);
  const SHOWN = ["#backup-toggle", "#ai-prompt", "#range-bottom", "#prev-bottom", "#next-bottom", "#table"];
  for (const width of [1000, 800, 740]) {
    await w(async () => { await self.__sheaf.sync.disconnect(); });
    const page = await env.context.newPage();
    await page.addInitScript(() => { window.LanguageModel = { availability: async () => "downloadable" }; });
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`chrome-extension://${env.extensionId}/library/library.html`);
    await page.waitForSelector("[data-ready]");
    await page.waitForSelector("#ai-prompt:not([hidden])");
    await page.evaluate(() => document.fonts.ready);
    await arm(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    // places on the page, wherever it is scrolled to
    const doc = async () => { const top = await page.evaluate(() => scrollY); return (await boxes(page, SHOWN)).map(([sel, x, y, bw, bh]) => [sel, x, Math.round((y + top) * 100) / 100, bw, bh]); };
    const first = await doc();
    assert.equal(first.length, SHOWN.length);
    await connect(page);
    assert.deepEqual(await doc(), first, `synced at ${width}`);
    await STATES.offline.go(page);
    await waitLine(page, STATES.offline.want);
    assert.deepEqual(await doc(), first, `offline at ${width}`);
    await w(() => { self.__fake.state.offline = false; });
    await STATES.reconnect.go(page);
    await waitLine(page, STATES.reconnect.want);
    assert.deepEqual(await doc(), first, `reconnect at ${width}`);
    assert.equal(await sideways(page), 0);
    if (SHOTS) await page.locator("#settings").screenshot({ path: path.join(SHOTS, `${width}-with-offer-footer.png`) });
    await w(() => { self.__fake.state.offline = false; self.__fake.state.silentWorks = true; });
    await page.close();
  }
});

test("connected, at every width from 1440 px down to a small phone: no sideways scroll and nothing cut off", async () => {
  await reset();
  await seed(3);
  const page = await open(1440, 800);
  await connect(page);
  for (const width of [1440, 1280, 1100, 1024, 960, 900, 721, 720, 600, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of ["synced", "offline"]) {
      if (name === "offline") await STATES.offline.go(page);
      await waitLine(page, STATES[name].want);
      assert.equal(await sideways(page), 0, `${name} at ${width}`);
      const ends = await page.evaluate(() => [...document.querySelectorAll("#sync-status, #sync time, #sync button, #sync a")].map((n) => n.getBoundingClientRect()).map((r) => [r.x, r.right]));
      for (const [x, right] of ends) assert.ok(x >= 0 && right <= width, `${name} at ${width}: ${x}..${right}`);
      if (name === "offline") await STATES.offline.leave(page);
    }
  }
  await page.close();
});

test("a sync that lands keeps the focus, the row being edited, the selection and an opened row; rows deleted elsewhere just go", async () => {
  await reset();
  const recs = await seed(8);
  const page = await open(1440, 800);
  await connect(page);
  // this computer and the sheet have exchanged changes before (the first time a sheet
  // removes pages here it asks first; that is another test)
  await w(async () => { const s = self.__sheaf.store; await s.setMeta({ syncedSheetId: (await s.getMeta()).spreadsheetId }); });
  const row = (i) => page.locator(`.row.body[data-key="${recs[i].key}"]`);

  // selection on two rows, an edit under way on a third, keyboard focus in the edit box
  await row(1).locator(".cb").click();
  await row(2).locator(".cb").click();
  await row(4).hover();
  await row(4).locator(".pill .edit").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  const editBox = await page.locator(".edit-name").elementHandle();
  await page.evaluate(() => { window.__rowNodes = 0; new MutationObserver((list) => { window.__rowNodes += list.length; }).observe(document.getElementById("tbody"), { childList: true }); });

  // meanwhile, elsewhere: one row renamed, one deleted, one selected row deleted, a new page saved
  await w(async ([k]) => {
    const [f] = self.__fake.sheets();
    const sheet = self.__fake.rows(f.id, "Library");
    sheet.find((r) => String(r[5]).includes(k))[0] = "Renamed on the phone";
    sheet.push(["Pasted elsewhere", "https://elsewhere.example/pasted"]);
  }, [JSON.stringify(recs[0].key)]);
  await deleteElsewhere([recs[2].key, recs[6].key]);
  const after = await syncNow();
  assert.equal(after.state, "idle");
  assert.equal((await allRecords(env.worker)).length, 7);
  await sleep(600);

  // the row being edited is the same node, with what was typed, and still has the keyboard
  assert.equal(await page.evaluate((n) => n.isConnected && document.activeElement === n, editBox), true);
  assert.equal(await page.locator(".edit-name").inputValue(), `${recs[4].name} typed`);
  await quiet(page, "no Undo for a delete made elsewhere");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 7);
  assert.equal(await row(4).locator(".c-name").innerText(), `${recs[4].name} typed`);
  assert.equal(await row(0).locator(".c-name").innerText(), "Renamed on the phone");
  assert.equal(await row(2).count(), 0);
  assert.equal(await row(6).count(), 0);
  assert.equal(await page.locator(".row.body .c-name", { hasText: "Pasted elsewhere" }).count(), 1);
  // the selection keeps the row that is still here and drops the one that went
  assert.equal(await row(1).locator(".cb").getAttribute("aria-checked"), "true");
  assert.equal(await page.locator('.row.body .cb[aria-checked="true"]').count(), 1);
  assert.match(await page.locator("#thead .bulk").innerText(), /^1 selected/);
  await quiet(page);
  assert.equal(await page.locator("#undo").count(), 0);

  // focus on a row's link survives a sync that changes another row
  await row(3).locator(".c-link a").focus();
  await deleteElsewhere([recs[7].key]);
  await syncNow();
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 6);
  assert.equal(await page.evaluate(() => document.activeElement.closest(".row")?.dataset.key), recs[3].key);
  assert.equal(await page.evaluate(() => document.activeElement.tagName), "A");

  // a sync with nothing new redraws no row at all
  await page.evaluate(() => { window.__rowNodes = 0; });
  await syncNow();
  await syncNow();
  await sleep(500);
  assert.equal(await page.evaluate(() => window.__rowNodes), 0);
  await page.close();

  // phone: a row opened by a tap stays open when a sync changes another row
  const phone = await open(390, 844);
  await waitLine(phone, /^Synced with Google/);
  const opened = phone.locator(`.row.body[data-key="${recs[3].key}"]`);
  await opened.locator(".c-name").click();
  assert.equal(await opened.locator(".pill").isVisible(), true);
  await deleteElsewhere([recs[5].key]);
  await syncNow();
  await phone.waitForFunction(() => document.querySelectorAll(".row.body").length === 5);
  assert.equal(await opened.locator(".pill").isVisible(), true);
  await phone.close();
});

test("with a row of actions under the mouse, a sync does not make the page flicker", async () => {
  await reset();
  const page = await open(1440, 800);
  await connect(page);
  const recs = await seed(5);
  await page.waitForFunction(() => document.querySelectorAll(".row.body").length === 5);
  await w(() => self.__sheaf.sync.syncNow());
  await page.locator(`.row.body[data-key="${recs[1].key}"]`).hover();
  await sleep(300);
  await page.screenshot(); // the first picture of a page can differ by a shade from the next
  const before = await page.screenshot();
  await syncNow();
  await sleep(400);
  const after = await page.screenshot();
  if (SHOTS && !before.equals(after)) { fs.writeFileSync(path.join(SHOTS, "flicker-before.png"), before); fs.writeFileSync(path.join(SHOTS, "flicker-after.png"), after); }
  assert.ok(before.equals(after), "the page looks the same after a sync with nothing new");
  await page.close();
});

// ---- the toolbar popup: one Google line at its foot ----
const openPopup = async () => {
  const popup = await env.context.newPage();
  await popup.setViewportSize({ width: 300, height: 400 });
  await popup.goto(`chrome-extension://${env.extensionId}/popup/popup.html`);
  await popup.waitForSelector("[data-ready]");
  return popup;
};
const foot = async (popup) => (await popup.locator("#google").innerText()).replace(/\s+/g, " ").trim();
const waitFoot = (popup, re) => popup.waitForFunction((src) => new RegExp(src).test(document.getElementById("google").innerText.replace(/\s+/g, " ").trim()), re.source, { timeout: 5000 })
  .catch(async () => { throw new Error(`the popup's line reads "${await foot(popup)}", waited for ${re}`); });

test("popup, not connected: says the sites are on this computer only and offers Connect Google; the worker carries the sign-in on after the popup closes", async () => {
  await reset();
  await seed(3);
  await sheetFromElsewhere(2);
  const asked = () => w(() => self.__fake.state.calls.length + self.__fake.state.windows + self.__fake.state.silentAttempts);
  const before = await asked();
  const popup = await openPopup();
  assert.equal(await foot(popup), "Saved on this computer Connect Google");
  assert.equal(await popup.locator("#google button").count(), 1);
  assert.equal(await popup.locator("#google-text").getAttribute("role"), "status");
  const height = (await popup.locator("#google").boundingBox()).height;
  assert.equal(await asked(), before, "nothing asked of Google by opening the popup");

  await hold("signIn");
  await popup.locator("#google button").click();
  await waitFoot(popup, /^Connecting to Google…$/);
  assert.equal(await popup.locator("#google button").count(), 0, "nothing to press twice");
  assert.equal((await popup.locator("#google").boundingBox()).height, height, "the line keeps its height");
  // Google's window takes the focus and the popup closes
  await popup.close();
  // a library opened meanwhile knows a sign-in is under way
  const page = await open();
  await waitLine(page, /^Connect Google Connecting…$/);
  assert.equal(await page.locator("#sync button").getAttribute("aria-disabled"), "true", "in its place, not to be pressed");
  await release("signIn");
  // and it hears how it went, with the sentence about the first merge
  await waitLine(page, /^Added 2 sites from Google and sent 3 of yours\. Open sheet · Disconnect$/);
  assert.equal((await w(() => self.__sheaf.sync.status())).connected, true);
  await page.close();

  // the popup, opened again: connected, calm, nothing to press
  const again = await openPopup();
  assert.equal(await foot(again), "Synced with Google · just now");
  assert.equal(await again.locator("#google button, #google a").count(), 0);
  assert.equal((await again.locator("#google").boundingBox()).height, height);
  await again.close();
});

test("popup: a sign-in that was cancelled is said the next time the popup or the library opens, with Connect Google still there", async () => {
  await reset();
  await seed(2);
  const popup = await openPopup();
  await hold("signIn");
  await popup.locator("#google button").click();
  await waitFoot(popup, /^Connecting to Google…$/);
  await popup.close();
  await w(() => { self.__fake.state.userCancels = true; });
  await release("signIn");
  await w(async () => { while ((await self.__sheaf.sync.status()).connecting) await new Promise((r) => setTimeout(r, 20)); });

  const again = await openPopup();
  assert.equal(await foot(again), "Sign-in was cancelled Connect Google");
  // said once: the person has seen it, so a page opened afterwards does not repeat it
  await again.waitForFunction(async () => !(await chrome.runtime.sendMessage({ type: "sync-status" })).connectFailed);
  const page = await open();
  assert.match(await line(page), NOT_CONNECTED);
  const later = await openPopup();
  assert.equal(await foot(later), "Saved on this computer Connect Google");
  await later.close();
  await page.close();

  // a popup left open (the sign-in needed no window) shows the answer itself
  await w(() => { self.__fake.state.userCancels = false; });
  await again.locator("#google button").click();
  await waitFoot(again, /^(Syncing…|Synced with Google · just now)$/);
  await waitFoot(again, /^Synced with Google · just now$/);
  await again.close();
});

test("popup, connected: offline reads Not synced yet, and a sign-in or a paused sync that needs the person is one short line that opens the library", async () => {
  await reset();
  const recs = await seed(14);
  const page = await open();
  await connect(page);
  await page.close();

  await STATES.offline.go();
  let popup = await openPopup();
  assert.equal(await foot(popup), "Not synced yet · will retry");
  assert.equal(await popup.locator("#google button, #google a").count(), 0);
  // an open popup follows the sync
  await w(() => { self.__fake.state.offline = false; });
  await syncNow();
  await waitFoot(popup, /^Synced with Google · just now$/);
  await popup.close();

  await STATES.reconnect.go();
  popup = await openPopup();
  assert.equal(await foot(popup), "Google sign-in needed Fix in library ↗");
  assert.equal(await popup.locator("#google button").count(), 0, "the sign-in is done in the library");
  await popup.locator("#google a").click();
  // Chrome opens the library in a tab of its own (or brings forward the one already open)
  let library;
  for (let i = 0; i < 100 && !library; i++) { library = env.context.pages().find((p) => p.url().includes("library/library.html")); if (!library) await sleep(50); }
  assert.ok(library, "the library opened");
  await library.waitForSelector("[data-ready]");
  await arm(library);
  await waitLine(library, STATES.reconnect.want);
  await w(() => { self.__fake.state.silentWorks = true; });
  await library.locator("#sync button", { hasText: "Reconnect Google" }).click();
  await connected(library);
  await library.close();
  if (!popup.isClosed()) await popup.close();

  await deleteElsewhere(recs.slice(0, 12).map((r) => r.key));
  await syncNow();
  popup = await openPopup();
  assert.equal(await foot(popup), "Sync paused Review in library ↗");
  assert.ok(await popup.evaluate(() => document.body.scrollWidth) <= 300);
  await popup.close();
});

test("a sign-in cancelled from the popup is said in a library that opens first, once, and not again on reload", async () => {
  await reset();
  await seed(2);
  const popup = await openPopup();
  await hold("signIn");
  await popup.locator("#google button").click();
  await waitFoot(popup, /^Connecting to Google…$/);
  await popup.close();
  await w(() => { self.__fake.state.userCancels = true; });
  await release("signIn");
  await w(async () => { while ((await self.__sheaf.sync.status()).connecting) await new Promise((r) => setTimeout(r, 20)); });
  const page = await open();
  await page.bringToFront();
  await waitLine(page, /^Connect Google Sign-in was cancelled$/);
  await page.reload();
  await page.waitForSelector("[data-ready]");
  await arm(page);
  assert.match(await line(page), NOT_CONNECTED);
  await page.close();
});

test("popup: the keyboard stays on the Google line through a cancelled sign-in, and no answer from the worker brings the button back", async () => {
  await reset();
  await seed(2);
  await w(() => { self.__fake.state.userCancels = true; });
  const popup = await openPopup();
  await hold("signIn");
  await popup.locator("#google button").focus();
  await popup.keyboard.press("Enter");
  await waitFoot(popup, /^Connecting to Google…$/);
  await release("signIn");
  await waitFoot(popup, /^Sign-in was cancelled Connect Google$/);
  assert.equal(await popup.evaluate(() => document.activeElement.id), "google-connect");
  assert.ok((await popup.locator("#google-text").boundingBox()).height <= 16, "one line");
  await popup.close();

  // the worker never answers the request (it was restarted): the popup asks how things stand
  await reset();
  const silent = await env.context.newPage();
  await silent.setViewportSize({ width: 300, height: 400 });
  await silent.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, ...rest) => (msg?.type === "sync-connect" ? Promise.reject(new Error("no answer")) : send(msg, ...rest));
  });
  await silent.goto(`chrome-extension://${env.extensionId}/popup/popup.html`);
  await silent.waitForSelector("[data-ready]");
  await silent.locator("#google button").click();
  await waitFoot(silent, /^Saved on this computer Connect Google$/);
  await silent.close();
});

test("a Reconnect that is cancelled says so in the line, and Reconnect Google stays", async () => {
  await reset();
  await seed(3);
  const page = await open();
  await connect(page);
  await STATES.reconnect.go(page);
  await waitLine(page, STATES.reconnect.want);
  await w(() => { self.__fake.state.userCancels = true; });
  const where = await page.locator("#sync button", { hasText: "Reconnect Google" }).boundingBox();
  await page.locator("#sync button", { hasText: "Reconnect Google" }).click();
  await waitLine(page, /^Reconnect Google Sign-in was cancelled Open sheet · Disconnect$/);
  assert.deepEqual(await page.locator("#sync button", { hasText: "Reconnect Google" }).boundingBox(), where);
  // the words leave by themselves
  await waitLine(page, STATES.reconnect.want, 9000);
  await w(() => { self.__fake.state.userCancels = false; });
  await STATES.reconnect.leave(page);
  await page.close();
});

test("in a narrow window the line still says why to connect and that the sync is live, in fewer words", async () => {
  await reset();
  await seed(3);
  const page = await open(768, 800);
  assert.equal(await line(page), "Connect Google Your sites are kept on this computer only. Connect to keep them in your Google Sheet.");
  await connect(page);
  for (const width of [768, 390]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await line(page), "Synced with Google · just now Saves and deletes sync in seconds Open sheet · Disconnect");
    const note = await page.locator("#sync-note").boundingBox();
    assert.ok(note.x >= 0 && note.x + note.width <= width, `whole at ${width}`);
    assert.equal(await sideways(page), 0);
  }
  await page.setViewportSize({ width: 1024, height: 800 });
  assert.match(await line(page), /Every save, edit and delete goes to your sheet within seconds/);
  await page.close();
});

// Last in this file: the page clock it moves belongs to the whole browser.
test("what the line says after Connect, a cancelled sign-in and Disconnect is on screen beside the control, whole, at every width, and moves nothing", async () => {
  for (const width of [1440, 1024, 768, 390]) {
    await reset();
    await seed(60);
    await sheetFromElsewhere(2);
    const page = await open(width, 800);
    const place = () => boxes(page, ["#syncbar", "#tabrow", "#table"]);
    const first = await place();
    // the words are inside the window, not cut short, and nothing scrolls sideways
    const seen = async (re) => {
      await waitLine(page, re);
      const m = await page.evaluate(() => {
        const n = document.getElementById("sync-status");
        const r = n.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, cut: n.scrollWidth > n.clientWidth + 1, vh: innerHeight, vw: innerWidth, side: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      assert.ok(m.top >= 0 && m.bottom <= m.vh && m.left >= 0 && m.right <= m.vw && !m.cut && m.side === 0, `${re} at ${width}: ${JSON.stringify(m)}`);
      assert.equal(await page.locator("#notice").isVisible(), false, "said in the line itself, not beside the tabs");
      assert.deepEqual(await place(), first, `${re} at ${width}: the page below stayed where it was`);
      if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `said-${width}-${re.source.replace(/[^a-z]+/gi, "-").slice(0, 24)}.png`) }); }
    };
    await w(() => { self.__fake.state.userCancels = true; });
    await page.locator("#sync button").click();
    await seen(/Sign-in was cancelled$/);
    await w(() => { self.__fake.state.userCancels = false; });
    await page.locator("#sync button").click();
    await seen(/^Added 2 sites from Google and sent 60 of yours\./);
    await page.locator("#sync button", { hasText: "Disconnect" }).click();
    await seen(/Disconnected\. Your sheet and library were both kept\.$/);
    await page.close();
  }
});

test("a new sheet: the sentence says only what was sent", async () => {
  await reset();
  await seed(4);
  const page = await open();
  await page.locator("#sync button").click();
  await waitLine(page, /^Sent your 4 sites to Google\. Open sheet · Disconnect$/);
  await page.close();
});

test("on a phone the words stay at the same height from not connected to Connecting…, and the button keeps its place", async () => {
  await reset();
  await seed(2);
  const page = await open(390, 844);
  const textTop = (sel) => page.locator(sel).evaluate((n) => { const r = document.createRange(); r.selectNodeContents(n); return Math.round(r.getBoundingClientRect().top); });
  const before = await textTop("#sync-note");
  const button = await page.locator("#sync button").boundingBox();
  assert.ok(button.y > before, "what it says first, what can be pressed under it");
  assert.ok(button.height >= 40);
  await hold("signIn");
  await page.locator("#sync button").click();
  await waitLine(page, /^Connect Google Connecting…$/);
  assert.equal(await textTop("#sync-status"), before);
  await w(() => { self.__fake.state.userCancels = true; });
  await release("signIn");
  await waitLine(page, /^Connect Google Sign-in was cancelled$/);
  assert.equal(await textTop("#sync-status"), before);
  assert.deepEqual(await page.locator("#sync button").boundingBox(), button);
  await page.close();
});

test("the time since the last sync is not part of the announcement and moves on by itself", async () => {
  await reset();
  await seed(2);
  const page = await env.context.newPage();
  await page.clock.install();
  await page.goto(`chrome-extension://${env.extensionId}/library/library.html`);
  await page.waitForSelector("[data-ready]");
  await arm(page);
  await connect(page);
  assert.equal(await page.locator("#sync-status").getAttribute("role"), "status");
  assert.equal(await page.locator("#sync-status").innerText(), "Synced with Google");
  assert.equal(await page.locator("#sync time").innerText(), "just now");
  await page.clock.fastForward(5 * 60000 + 1000);
  await waitLine(page, new RegExp(`^Synced with Google · 5 minutes ago${LIVE} Open sheet · Disconnect$`));
  assert.equal(await page.locator("#sync-status").innerText(), "Synced with Google");
  await page.clock.fastForward(3 * 3600000);
  await waitLine(page, /^Synced with Google · 3 hours ago /);
  await page.close();
});
