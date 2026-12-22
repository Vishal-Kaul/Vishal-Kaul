import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, allRecords } from "./fixtures.mjs";

const sheafDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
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

// A copy of the extension whose command has no suggested key: what a user gets
// when Chrome skips the shortcut at install.
function unassignedCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheaf-nokey-"));
  fs.cpSync(sheafDir, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|dist|test)([\\/]|$)/.test(src) });
  const file = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  delete manifest.commands["save-and-close"].suggested_key;
  fs.writeFileSync(file, JSON.stringify(manifest));
  return dir;
}

test("with no Chrome shortcut, pressing the keys on a page saves that page and closes only it", async () => {
  const dir = unassignedCopy();
  const env = await launch({ extensionDir: dir });
  try {
    const { context, worker, serverUrl } = env;
    const cmd = (await worker.evaluate(() => chrome.commands.getAll())).find((c) => c.name === "save-and-close");
    assert.equal(cmd.shortcut, "");
    const keep = await context.newPage();
    await keep.goto(`${serverUrl}/blog.html`);
    const page = await context.newPage();
    await page.goto(`${serverUrl}/portfolio.html?pagekey=1`);
    await page.keyboard.press("Alt+Shift+KeyS");
    await waitFor(() => page.isClosed());
    const records = await allRecords(worker);
    assert.equal(records.length, 1);
    assert.match(records[0].url, /portfolio\.html\?pagekey=1$/);
    assert.equal(records[0].category, "Portfolio");
    assert.equal(keep.isClosed(), false);

    // The tab left in front says what happened, then the note goes away.
    await waitFor(() => keep.locator("#sheaf-toast").count());
    assert.equal(await keep.locator("#sheaf-toast").count(), 1);
    if (process.env.SHOT) { await sleep(400); await keep.screenshot({ path: process.env.SHOT }); }
    await waitFor(async () => (await keep.locator("#sheaf-toast").count()) === 0, 6000);

    // Other key combinations do nothing.
    await keep.bringToFront();
    await keep.keyboard.press("Alt+KeyS");
    await keep.keyboard.press("Control+Alt+Shift+KeyS");
    await sleep(600);
    assert.equal(keep.isClosed(), false);
    assert.equal((await allRecords(worker)).length, 1);
  } finally {
    await env.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("with Chrome's shortcut assigned, the page keys are left alone", async () => {
  const env = await launch();
  try {
    const { context, worker, serverUrl } = env;
    const page = await context.newPage();
    await page.goto(`${serverUrl}/portfolio.html?pagekey=2`);
    await sleep(300);
    // Playwright's key press reaches the page but not Chrome's own shortcut handling.
    await page.keyboard.press("Alt+Shift+KeyS");
    await sleep(800);
    assert.equal(page.isClosed(), false);
    assert.equal((await allRecords(worker)).length, 0);
  } finally {
    await env.close();
  }
});
