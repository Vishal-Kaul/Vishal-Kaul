import test from "node:test";
import assert from "node:assert/strict";
import { mergeImport, normalizeIncoming, recordsFromCsv, recordsFromJson, readImport } from "../lib/merge.js";
import { toCsv, toJson } from "../lib/csv.js";
import { newRecord, upgradeRecord } from "../lib/records.js";

const mk = (url, over = {}, now = 1000) =>
  upgradeRecord({ ...newRecord({ url, name: "A", category: "Blog", subcategory: "Design", categorySource: "rules" }, now), ...over });

test("re-importing an identical export changes nothing", () => {
  const existing = [mk("https://a.com/x", { visits: 7 }), mk("https://b.com", { visits: 3 })];
  const csv = recordsFromCsv(toCsv(existing), 9999);
  const out = mergeImport(existing, csv, 9999);
  assert.equal(out.records.length, 2);
  assert.deepEqual(out.records.map((r) => r.visits).sort(), [3, 7]);
  assert.equal(out.added, 0);
  assert.equal(out.updated, 0);
  const json = recordsFromJson(toJson(existing, 5));
  const out2 = mergeImport(existing, json, 9999);
  assert.deepEqual([out2.added, out2.updated, out2.records.length], [0, 0, 2]);
});

test("visits max, earliest savedAt, latest lastVisitedAt", () => {
  const e = [mk("https://a.com", { visits: 2, savedAt: 500, lastVisitedAt: 900 })];
  const i = [mk("https://a.com", { visits: 5, savedAt: 800, lastVisitedAt: 700 })];
  const { records, updated } = mergeImport(e, i, 2000);
  assert.deepEqual([records[0].visits, records[0].savedAt, records[0].lastVisitedAt], [5, 500, 900]);
  assert.equal(updated, 1);
});

test("incoming user category overrides existing rules one; rules does not override", () => {
  const e = [mk("https://a.com")];
  const up = mergeImport(e, [mk("https://a.com", { category: "Product", subcategory: "Productivity", categorySource: "user" })], 5);
  assert.equal(up.records[0].category, "Product");
  assert.equal(up.records[0].categorySource, "user");
  const keep = mergeImport([up.records[0]], [mk("https://a.com", { category: "Other", subcategory: "Resource", categorySource: "rules" })], 6);
  assert.equal(keep.records[0].category, "Product");
});

test("new records are added; existing never deleted", () => {
  const out = mergeImport([mk("https://a.com")], [mk("https://b.com")], 5);
  assert.equal(out.added, 1);
  assert.equal(out.records.length, 2);
});

test("normalizeIncoming fills defaults and rejects unsaveable", () => {
  const r = normalizeIncoming({ url: "https://www.x.com/p/" }, 42);
  assert.equal(r.key, "https://x.com/p");
  assert.equal(r.visits, 1);
  assert.equal(r.savedAt, 42);
  assert.equal(r.categorySource, "rules");
  assert.ok(r.category && r.subcategory && r.name);
  assert.equal(normalizeIncoming({ url: "chrome://x" }, 1), null);
  const bad = normalizeIncoming({ url: "https://x.com", category: "Nope", subcategory: "Zip", categorySource: "user" }, 1);
  assert.notEqual(bad.category, "Nope");
});

test("foreign CSV uses detected URL column and rules category", () => {
  const recs = recordsFromCsv("Title,Link,Notes\nMy Site,https://a.com/,n\nNoUrl,,x\n", 100);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, "My Site");
  assert.equal(recs[0].key, "https://a.com/");
});

test("hostile records are sanitised and CSV export still works", async () => {
  const { toCsv } = await import("../lib/csv.js");
  const now = 5000;
  const hostile = [
    { url: "https://a.com/1", name: "x".repeat(10000), savedAt: 1e20, lastVisitedAt: -1e20, visits: Infinity },
    { url: "https://a.com/2", name: "=cmd()", savedAt: NaN, visits: -5 },
    { url: "https://a.com/3", visits: NaN, savedAt: "99999999999999999999" },
    { url: "javascript:alert(1)", name: "bad" },
    { url: "https://a.com/" + "p".repeat(3000), name: "long" },
  ];
  const recs = hostile.map((r) => normalizeIncoming(r, now)).filter(Boolean);
  assert.equal(recs.length, 3);
  for (const r of recs) {
    assert.ok(Number.isSafeInteger(r.visits) && r.visits >= 1);
    assert.ok(Math.abs(r.savedAt) <= 8.64e15 && Math.abs(r.lastVisitedAt) <= 8.64e15);
    assert.ok(r.name.length <= 300);
  }
  const csv = toCsv(recs);
  assert.ok(csv.includes("'=cmd()"));
  const back = recordsFromCsv(csv, now);
  assert.equal(back.find((r) => r.key === "https://a.com/2").name, "=cmd()");
});

test("a CSV export round-trips every field", () => {
  const rec = mk("https://a.com/x", { name: "A, B", visits: 7, savedAt: 1000, lastVisitedAt: 5000, updatedAt: 6000, category: "Product", subcategory: "Design tool", categorySource: "user" });
  // the sheet carries no edit stamp: an imported page counts as added when it was imported
  assert.deepEqual(recordsFromCsv(toCsv([rec]), 9999), [{ ...rec, editedAt: 9999 }]);
});

test("the old six-column export still imports", () => {
  const old = "name,url,category,subcategory,visits,saved_at\r\nFigma,https://www.figma.com/,Product,Design tool,4,2026-11-24T00:00:00.000Z\r\n";
  const [r] = recordsFromCsv(old, 9999);
  assert.deepEqual([r.name, r.key, r.category, r.subcategory, r.visits, r.savedAt],
    ["Figma", "https://figma.com/", "Product", "Design tool", 4, Date.UTC(2026, 10, 24)]);
});

test("columns are found by header name: any case, any order, extras ignored, Site and Link accepted", () => {
  const sheet = [
    "Notes,VISITS,Link,Sub Category, Site ,Category,Saved_At,Colour",
    "x,12,https://www.figma.com/,Design tool,Figma,Product,2026-11-24T00:00:00.000Z,red",
    "y,3,https://nngroup.com/articles/,UX research,NN/g,blog,2026-11-25,blue",
  ].join("\n");
  const out = recordsFromCsv(sheet, 9999);
  assert.deepEqual(out.map((r) => [r.name, r.key, r.category, r.subcategory, r.visits, r.savedAt]), [
    ["Figma", "https://figma.com/", "Product", "Design tool", 12, Date.UTC(2026, 10, 24)],
    ["NN/g", "https://nngroup.com/articles", "Blog", "UX research", 3, Date.UTC(2026, 10, 25)],
  ]);
});

test("a semicolon file from a European Excel and a tab file from a paste both import", () => {
  const semi = "name;url;category;subcategory;visits\r\nFigma;https://figma.com/;Product;Design tool;9\r\n";
  assert.deepEqual(recordsFromCsv(semi, 1).map((r) => [r.name, r.category, r.visits]), [["Figma", "Product", 9]]);
  const tab = "Site\tLink\nFigma\thttps://figma.com/\n";
  assert.deepEqual(recordsFromCsv(tab, 1).map((r) => [r.name, r.key]), [["Figma", "https://figma.com/"]]);
});

test("bare domains get https://, with or without a header", () => {
  const withHeader = recordsFromCsv("Site,Link\nFigma,figma.com\nLinear,www.linear.app/features\nMail,mailto:a@b.com\n", 1);
  assert.deepEqual(withHeader.map((r) => [r.name, r.url]), [["Figma", "https://figma.com"], ["Linear", "https://www.linear.app/features"]]);
  const bare = recordsFromCsv("figma.com\nlinear.app\n", 1);
  assert.deepEqual(bare.map((r) => r.key), ["https://figma.com/", "https://linear.app/"]);
});

test("only ISO dates are trusted; anything else falls back to the import time", () => {
  const out = recordsFromCsv("name,url,saved_at\nA,https://a.com/,11/24/2026\nB,https://b.com/,2026-11-24 10:30:00\nC,https://c.com/,45985\n", 777);
  assert.deepEqual(out.map((r) => r.savedAt), [777, new Date("2026-11-24T10:30:00").getTime(), 777]);
});

test("a Category cell written the way the library shows it is understood", () => {
  const out = recordsFromCsv("site,link,category\nFigma,https://figma.com/,Product · Design tool\nBlog,https://b.com/,blog\n", 1);
  assert.deepEqual(out.map((r) => [r.category, r.subcategory]), [["Product", "Design tool"], ["Blog", "Design"]]);
});

test("category_source only accepts known values", () => {
  const out = recordsFromCsv("url,category,subcategory,category_source\nhttps://a.com/,Blog,AI,USER\nhttps://b.com/,Blog,AI,whatever\n", 1);
  assert.deepEqual(out.map((r) => r.categorySource), ["user", "rules"]);
});

test("readImport counts the rows it could not use", () => {
  const csv = readImport("Site,Link\nA,https://a.com/\nB,not a link\nC,\nD,chrome://settings\nE,https://e.com/\n", "links.csv", 1);
  assert.equal(csv.records.length, 2);
  assert.equal(csv.skipped, 3);
  const headless = readImport("A,https://a.com/\nB,nope\n", "links.csv", 1);
  assert.deepEqual([headless.records.length, headless.skipped], [1, 1]);
  const json = readImport(JSON.stringify({ records: [{ url: "https://a.com/" }, { url: "javascript:1" }, null] }), "x.json", 1);
  assert.deepEqual([json.records.length, json.skipped], [1, 2]);
});

test("readImport finds nothing in a file with no links, and throws only on broken JSON", () => {
  assert.deepEqual(readImport("hello,world\nfoo,bar\n", "notes.csv", 1), { records: [], skipped: 2 });
  assert.deepEqual(readImport("", "empty.csv", 1), { records: [], skipped: 0 });
  assert.deepEqual(readImport('{"hello":1}', "x.json", 1), { records: [], skipped: 0 });
  assert.throws(() => readImport('{"records": [', "x.json", 1));
  assert.equal(readImport('[{"url":"https://a.com/"}]', "noext", 1).records.length, 1);
});

test("a row with no dates does not count as an update to a page already saved", () => {
  const existing = [mk("https://a.com/x", { visits: 4, lastVisitedAt: 2000 })];
  const out = mergeImport(existing, recordsFromCsv("Site,Link\nA,a.com/x\n", 9999), 9999);
  assert.equal(out.updated, 0);
  assert.deepEqual(out.records, existing);
});

test("a name or category changed in the spreadsheet is applied to a page already saved", () => {
  const existing = [mk("https://figma.com/", { name: "Figma", category: "Product", subcategory: "Design tool", visits: 4 }), mk("https://b.com/")];
  const csv = toCsv(existing).replace("Figma,", "Figma RENAMED,").replace("Product,Design tool", "Blog,AI");
  const file = readImport(csv, "edited.csv", 9999);
  const out = mergeImport(existing, file.records, 9999, file.edits);
  const rec = out.records.find((r) => r.key === "https://figma.com/");
  assert.deepEqual([rec.name, rec.category, rec.subcategory, rec.categorySource, rec.visits, rec.updatedAt], ["Figma RENAMED", "Blog", "AI", "user", 4, 9999]);
  assert.deepEqual([out.added, out.updated], [0, 1]);
  // the untouched row stays exactly as it was
  assert.deepEqual(out.records.find((r) => r.key === "https://b.com/"), existing[1]);
});

test("a spreadsheet without a name or category column changes neither", () => {
  const existing = [mk("https://figma.com/", { name: "Figma", category: "Product", subcategory: "Design tool" })];
  const file = readImport("Link\r\nhttps://figma.com/\r\n", "links.csv", 9999);
  const out = mergeImport(existing, file.records, 9999, file.edits);
  assert.deepEqual(out.records, existing);
  assert.equal(out.updated, 0);
});

test("a JSON backup never renames a page already saved", () => {
  const existing = [mk("https://figma.com/", { name: "Figma" })];
  const file = readImport(toJson([{ ...existing[0], name: "Old name" }], 5), "backup.json", 9999);
  const out = mergeImport(existing, file.records, 9999, file.edits);
  assert.equal(out.records[0].name, "Figma");
  assert.equal(out.updated, 0);
});

test("a link column headed Website keeps the other labelled columns", () => {
  const { records } = readImport("Name,Website,Category,Subcategory,Visits\r\nLinear,https://linear.app,Product,Productivity,55\r\n", "x.csv", 5);
  assert.deepEqual([records[0].name, records[0].category, records[0].subcategory, records[0].visits], ["Linear", "Product", "Productivity", 55]);
});

test("a link column with an unknown heading still keeps category and visits", () => {
  const { records, skipped } = readImport("Name,Where,Category,Subcategory,Visits\r\nLinear,https://linear.app,Product,Productivity,55\r\n", "x.csv", 5);
  assert.equal(skipped, 0);
  assert.equal(records.length, 1);
  assert.deepEqual([records[0].name, records[0].category, records[0].subcategory, records[0].visits], ["Linear", "Product", "Productivity", 55]);
});
