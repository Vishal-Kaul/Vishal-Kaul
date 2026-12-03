import test from "node:test";
import assert from "node:assert/strict";
import { readWithTimeout, signalsFor, closeSavedTab } from "../lib/save-tab.js";

const never = () => new Promise(() => {});

test("a page read that never answers gives up after the timeout", async () => {
  const t0 = Date.now();
  assert.equal(await readWithTimeout(never, 30), null);
  assert.ok(Date.now() - t0 < 1000);
});

test("a page read that throws or rejects resolves to null", async () => {
  assert.equal(await readWithTimeout(() => Promise.reject(new Error("no access")), 30), null);
  assert.equal(await readWithTimeout(() => { throw new Error("sync"); }, 30), null);
});

test("a quick page read wins the race", async () => {
  assert.deepEqual(await readWithTimeout(async () => ({ url: "https://a.com/" }), 30), { url: "https://a.com/" });
});

test("without page signals the tab's own title and url are used", () => {
  const tab = { url: "https://a.com/x", title: "A page" };
  assert.deepEqual(signalsFor(tab, null), { url: "https://a.com/x", title: "A page" });
  assert.equal(signalsFor({ url: "https://a.com/x", title: "" }, null), null);
  assert.equal(signalsFor({ url: "", title: "New Tab" }, null), null);
});

test("page signals with an empty title borrow the tab title", () => {
  const tab = { url: "https://a.com/x", title: "A page" };
  assert.equal(signalsFor(tab, { url: "https://a.com/x", title: "" }).title, "A page");
  assert.equal(signalsFor(tab, { url: "https://a.com/x", title: "Real" }).title, "Real");
  // ...but not when the page that answered is a different page from the tab's
  assert.equal(signalsFor(tab, { url: "https://a.com/other", title: "" }).title, "");
});

function fakeTabs(tabs) {
  const calls = [];
  return {
    calls,
    async get(id) {
      const t = tabs.find((x) => x.id === id);
      if (!t) throw new Error("No tab with id");
      return t;
    },
    async query({ windowId }) { return tabs.filter((t) => t.windowId === windowId); },
    async create(props) { calls.push(["create", props]); tabs.push({ id: 99, windowId: props.windowId, url: "chrome://newtab/" }); },
    async remove(id) { calls.push(["remove", id]); },
  };
}

test("closes the tab when it still shows the saved page", async () => {
  const api = fakeTabs([{ id: 1, windowId: 7, url: "https://a.com/x?utm_source=n" }, { id: 2, windowId: 7, url: "https://b.com/" }]);
  assert.equal(await closeSavedTab(api, 1, "https://a.com/x"), "closed");
  assert.deepEqual(api.calls, [["remove", 1]]);
});

test("does not close a tab that has moved to another page", async () => {
  const api = fakeTabs([{ id: 1, windowId: 7, url: "https://a.com/other" }, { id: 2, windowId: 7, url: "https://b.com/" }]);
  assert.equal(await closeSavedTab(api, 1, "https://a.com/x"), "moved");
  assert.deepEqual(api.calls, []);
});

test("does not close a different hash route", async () => {
  const api = fakeTabs([{ id: 1, windowId: 7, url: "https://a.com/#/projects/beta" }, { id: 2, windowId: 7, url: "https://b.com/" }]);
  assert.equal(await closeSavedTab(api, 1, "https://a.com/#/projects/alpha"), "moved");
  assert.deepEqual(api.calls, []);
});

test("a pinned tab is kept", async () => {
  const api = fakeTabs([{ id: 1, windowId: 7, url: "https://a.com/x", pinned: true }, { id: 2, windowId: 7, url: "https://b.com/" }]);
  assert.equal(await closeSavedTab(api, 1, "https://a.com/x"), "pinned");
  assert.deepEqual(api.calls, []);
});

test("the last tab in a window gets a new tab first so the window stays", async () => {
  const api = fakeTabs([{ id: 1, windowId: 7, url: "https://a.com/x" }, { id: 2, windowId: 8, url: "https://b.com/" }]);
  assert.equal(await closeSavedTab(api, 1, "https://a.com/x"), "closed");
  assert.deepEqual(api.calls, [["create", { windowId: 7 }], ["remove", 1]]);
});

test("a tab that is already gone is reported as gone", async () => {
  const api = fakeTabs([]);
  assert.equal(await closeSavedTab(api, 1, "https://a.com/x"), "gone");
});
