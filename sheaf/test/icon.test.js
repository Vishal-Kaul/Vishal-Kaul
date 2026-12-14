import test from "node:test";
import assert from "node:assert/strict";

// A minimal chrome.action: records the badge text per tab.
const badges = new Map();
let active = 1;
globalThis.chrome = {
  tabs: { query: async () => [{ id: active }] },
  action: {
    setIcon: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeText: async ({ tabId, text }) => { badges.set(tabId, text); },
  },
};
const icon = await import("../background/icon.js");

test("the error mark stays for its full time, whatever else redraws the icon", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  icon.setResolver(async () => ({ visits: 7 }));
  await icon.flashError();
  assert.equal(badges.get(1), "✕");
  // a late tab update, or a library write, asks for the tab's normal state
  await icon.showFor(1, null);
  await icon.showFor(1, { visits: 7 });
  assert.equal(badges.get(1), "✕");
  // other tabs are not held up
  await icon.showFor(2, { visits: 3 });
  assert.equal(badges.get(2), "3");

  t.mock.timers.tick(1500);
  await new Promise((r) => setImmediate(r));
  assert.equal(badges.get(1), "7");
  await icon.showFor(1, null);
  assert.equal(badges.get(1), "");
});

test("a second failure on another tab does not strand the first mark", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  icon.setResolver(async () => null);
  active = 1;
  await icon.flashError();
  active = 2;
  await icon.flashError();
  assert.equal(badges.get(2), "✕");
  t.mock.timers.tick(1500);
  await new Promise((r) => setImmediate(r));
  assert.equal(badges.get(1), "");
  assert.equal(badges.get(2), "");
});
