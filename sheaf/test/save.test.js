import test from "node:test";
import assert from "node:assert/strict";
import { savePage } from "../lib/save.js";
import { createStore, memoryArea } from "../lib/store.js";

const sig = (url) => ({ url, title: "Hello", headings: [], description: "", siteName: "", text: "" });

test("new URL is saved with visits 1", async () => {
  const s = createStore(memoryArea());
  const r = await savePage(s, { url: "https://example.com/a", signals: sig("https://example.com/a") }, 1000);
  assert.equal(r.status, "saved");
  assert.equal(r.record.categorySource, "rules");
  const all = await s.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].visits, 1);
});

test("same URL with different utm_ is exists, count stays 1", async () => {
  const s = createStore(memoryArea());
  await savePage(s, { url: "https://example.com/a", signals: null }, 1000);
  const r = await savePage(s, { url: "https://example.com/a?utm_source=x", signals: null }, 2000);
  assert.equal(r.status, "exists");
  assert.equal(r.record.key, "https://example.com/a");
  const all = await s.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].visits, 1);
  assert.equal(all[0].updatedAt, 1000);
});

test("chrome://newtab is unsaveable and writes nothing", async () => {
  const s = createStore(memoryArea());
  const r = await savePage(s, { url: "chrome://newtab", signals: null }, 1000);
  assert.equal(r.status, "unsaveable");
  assert.equal((await s.all()).length, 0);
});

test("null signals gives Other · Resource and displayLink name", async () => {
  const s = createStore(memoryArea());
  const r = await savePage(s, { url: "https://www.example.com/a/", signals: null }, 1000);
  assert.equal(r.record.category, "Other");
  assert.equal(r.record.subcategory, "Resource");
  assert.equal(r.record.name, "example.com/a");
});

test("names are capped at 200 characters", async () => {
  const s = createStore(memoryArea());
  const url = "https://example.com/long";
  const r = await savePage(s, { url, signals: { ...sig(url), title: "x".repeat(500) } }, 1000);
  assert.equal(r.record.name.length, 200);
});

test("a PDF is named from the last path segment, with or without signals", async () => {
  const s = createStore(memoryArea());
  const a = await savePage(s, { url: "https://example.com/files/Annual%20Report%202024.pdf", signals: null }, 1000);
  assert.equal(a.record.name, "Annual Report 2024.pdf");
  const url = "https://example.com/papers/attention.PDF?download=1";
  const b = await savePage(s, { url, signals: { ...sig(url), title: "Microsoft Word - draft_final.docx" } }, 1000);
  assert.equal(b.record.name, "attention.PDF");
});

test("two hash routes of one app are two entries", async () => {
  const s = createStore(memoryArea());
  const a = await savePage(s, { url: "https://app.example.com/#/projects/alpha", signals: null }, 1000);
  const b = await savePage(s, { url: "https://app.example.com/#/projects/beta", signals: null }, 2000);
  assert.equal(a.status, "saved");
  assert.equal(b.status, "saved");
  assert.equal((await s.all()).length, 2);
  const again = await savePage(s, { url: "https://app.example.com/#/projects/beta", signals: null }, 3000);
  assert.equal(again.status, "exists");
  assert.equal(again.record.key, "https://app.example.com/#/projects/beta");
});
