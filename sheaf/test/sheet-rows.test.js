import test from "node:test";
import assert from "node:assert/strict";
import { toSheet, fromSheet, sheetTitle, sameCells, LIBRARY_TAB, SYNC_TAB, LIBRARY_HEADER, SYNC_HEADER } from "../lib/sheet-rows.js";
import { merge, normalizeState } from "../lib/sync-merge.js";
import { newRecord, applyEdit, countVisit, after } from "../lib/records.js";
import { PRODUCT_NAME } from "../lib/config.js";

const NOW = Date.UTC(2026, 11, 22, 12);
const T0 = Date.UTC(2026, 10, 3, 9, 30);
const rec = (url, name, at = T0, dev = "devA", cat = ["Product", "Design tool"]) =>
  newRecord({ url, name, category: cat[0], subcategory: cat[1], categorySource: "rules" }, at, dev);
const figma = countVisit(countVisit(rec("https://www.figma.com/", "Figma"), "devA", T0 + 1000), "devB", T0 + 2000);
const nng = applyEdit(rec("https://www.nngroup.com/articles/", "NN/g", T0 + 86400000, "devB", ["Blog", "UX research"]), { name: "Nielsen Norman" }, T0 + 90000000);
const studio = applyEdit(rec("https://example.org/studio", "Studio", T0 - 86400000), { category: "Service", subcategory: "Agency" }, T0);
const goneRec = rec("https://gone.example.com/", "Gone");
const lib = normalizeState({ records: [figma, nng, studio], tombstones: [{ key: goneRec.key, deletedAt: after(T0 + 5000, goneRec.editedAt), record: goneRec }] });
const sheet = () => toSheet(lib);
// What the Sheets API hands back: every cell as text, trailing empty cells dropped.
const asRead = (rows) => rows.map((r) => { const out = r.map((c) => String(c)); while (out.length && out.at(-1) === "") out.pop(); return out; });
const read = (library, sync = sheet().sync, now = NOW) => fromSheet({ library: asRead(library), sync: sync && asRead(sync) }, now);
const byKey = (s) => Object.fromEntries(s.records.map((r) => [r.key, r]));
const col = (name) => LIBRARY_HEADER.indexOf(name);
const rowOf = (rows, name) => rows.find((r) => r[0] === name);

test("the sheet is named after the product and has a library tab and a sync tab", () => {
  assert.equal(sheetTitle(), `${PRODUCT_NAME} library`);
  assert.equal(LIBRARY_TAB, "Library");
  assert.equal(SYNC_TAB, "Sync");
});

test("the human columns come first: Site, Link, Category, Visits, Saved; one machine column follows", () => {
  const { library } = sheet();
  assert.deepEqual(library[0].slice(0, 5), ["Site", "Link", "Category", "Visits", "Saved"]);
  assert.equal(library[0].length, 6);
  // newest first
  assert.deepEqual(library.slice(1).map((r) => r.slice(0, 5)), [
    ["Nielsen Norman", "https://www.nngroup.com/articles/", "Blog · UX research", 1, "2026-11-04"],
    ["Figma", "https://www.figma.com/", "Product · Design tool", 3, "2026-11-03"],
    ["Studio", "https://example.org/studio", "Service · Agency", 1, "2026-11-02"],
  ]);
  for (const r of library.slice(1)) assert.equal(typeof r[5], "string");
  assert.ok(library.every((r) => r.length === 6));
});

test("deleted pages are not in the library tab; they are listed on the sync tab", () => {
  const { library, sync } = sheet();
  assert.ok(!JSON.stringify(library).includes("gone.example.com"));
  assert.deepEqual(sync[0], SYNC_HEADER);
  assert.equal(sync.length, 2);
  assert.deepEqual(sync[1].slice(0, 2), ["https://gone.example.com/", new Date(lib.tombstones[0].deletedAt).toISOString()]);
});

test("writing then reading gives back exactly the same library", () => {
  const s = sheet();
  const back = read(s.library, s.sync);
  assert.deepEqual({ records: back.records, tombstones: back.tombstones }, lib);
  assert.deepEqual([back.skipped, back.handEdits, back.adopted], [0, 0, 0]);
  // and so syncing an unchanged sheet changes nothing, at any later time
  assert.deepEqual(merge(lib, read(s.library, s.sync, NOW + 1e9)), lib);
  assert.deepEqual(toSheet(merge(lib, back)), s);
});

test("an empty or missing sheet reads as nothing, never as 'delete everything'", () => {
  for (const s of [{}, { library: [], sync: [] }, { library: [LIBRARY_HEADER] }, { library: undefined, sync: null }]) {
    const back = fromSheet(s, NOW);
    assert.deepEqual([back.records, back.tombstones], [[], []]);
    assert.deepEqual(merge(lib, back), lib);
  }
});

test("a row deleted by hand is not a delete: the page stays and returns to the sheet", () => {
  const s = sheet();
  const cut = s.library.filter((r) => r[0] !== "Figma");
  const back = read(cut);
  assert.equal(back.records.length, 2);
  assert.deepEqual(back.tombstones.map((t) => t.key), [goneRec.key]);
  const merged = merge(lib, back);
  assert.deepEqual(merged, lib);
  assert.ok(rowOf(toSheet(merged).library, "Figma"));
});

test("a sorted sheet reads the same, and its order can be kept when writing back", () => {
  const s = sheet();
  const sorted = [s.library[0], ...s.library.slice(1).sort((a, b) => a[0].localeCompare(b[0]))];
  const back = read(sorted);
  assert.deepEqual({ records: back.records, tombstones: back.tombstones }, lib);
  assert.deepEqual(back.order, [figma.key, nng.key, studio.key]);
  const extra = rec("https://new.example.com/", "Brand new", T0 - 5 * 86400000);
  const again = toSheet(merge(lib, { records: [extra], tombstones: [] }), { order: back.order });
  // pages the sheet has not seen go on top; the rest stay where the user put them
  assert.deepEqual(again.library.slice(1).map((r) => r[0]), ["Brand new", "Figma", "Nielsen Norman", "Studio"]);
});

test("blank rows, and the header sorted into the middle, are harmless", () => {
  const s = sheet();
  const messy = [[], s.library[1], ["", "", ""], s.library[0], s.library[2], [" "], s.library[3], []];
  const back = read(messy);
  assert.deepEqual({ records: back.records, tombstones: back.tombstones }, lib);
  assert.equal(back.skipped, 0);
});

test("columns moved around, and extra columns added, do not matter", () => {
  const s = sheet();
  // the user drags Category to the front, adds a Notes column, and pushes the machine column further right
  const moved = s.library.map((r, i) => [r[2], r[0], i ? "my note" : "Notes", r[1], r[4], r[3], "", r[5]]);
  const back = read(moved);
  assert.deepEqual({ records: back.records, tombstones: back.tombstones }, lib);
  assert.deepEqual([back.handEdits, back.adopted, back.skipped], [0, 0, 0]);
  // an edit made in the moved Site column is still found
  rowOf(moved, "Product · Design tool")[1] = "Figma (design)";
  assert.equal(byKey(read(moved))[figma.key].name, "Figma (design)");
});

test("a Site cell edited by hand is adopted as the user's rename", () => {
  const s = sheet();
  rowOf(s.library, "Figma")[col("Site")] = "  Figma, the design tool ";
  const back = read(s.library);
  assert.equal(back.handEdits, 1);
  const r = byKey(back)[figma.key];
  assert.deepEqual([r.name, r.nameEditedAt, r.editedAt], ["Figma, the design tool", 1, figma.editedAt]);
  assert.deepEqual([r.visits, r.visitsBy, r.savedAt, r.categoryEditedAt], [figma.visits, figma.visitsBy, figma.savedAt, 0]);
  // it beats the name this computer has, and nothing else about the page moves
  const m = byKey(merge(lib, back))[figma.key];
  assert.deepEqual(m, { ...figma, name: "Figma, the design tool", nameEditedAt: 1 });
  // an emptied Site cell is not a rename
  rowOf(s.library, "  Figma, the design tool ")[col("Site")] = "";
  const blanked = read(s.library);
  assert.equal(blanked.handEdits, 0);
  assert.equal(byKey(blanked)[figma.key].name, "Figma");
});

test("a rename typed in the sheet counts as later than the name it replaced, even on a slow clock", () => {
  const s = sheet();
  rowOf(s.library, "Nielsen Norman")[col("Site")] = "NN Group";
  const r = byKey(read(s.library, s.sync, 1000))[nng.key];
  assert.equal(r.nameEditedAt, nng.nameEditedAt + 1);
  assert.equal(byKey(merge(lib, read(s.library, s.sync, 1000)))[nng.key].name, "NN Group");
});

test("a Category cell edited by hand is adopted as the user's choice, in any letter case", () => {
  const s = sheet();
  rowOf(s.library, "Figma")[col("Category")] = "blog · ai";
  const back = read(s.library);
  assert.equal(back.handEdits, 1);
  const r = byKey(back)[figma.key];
  assert.deepEqual([r.category, r.subcategory, r.categorySource, r.categoryEditedAt, r.nameEditedAt, r.name], ["Blog", "AI", "user", 1, 0, "Figma"]);
  // a main category alone files it under that category's usual subcategory
  rowOf(s.library, "Figma")[col("Category")] = "Service";
  const main = byKey(read(s.library))[figma.key];
  assert.deepEqual([main.category, main.subcategory, main.categorySource], ["Service", "Agency", "user"]);
});

test("a Category cell that is not one of the categories is ignored, and the page keeps its own", () => {
  const s = sheet();
  for (const text of ["Cool stuff", "Product · Nonsense", "", "·"]) {
    rowOf(s.library, "Figma")[col("Category")] = text;
    const back = read(s.library);
    assert.equal(back.handEdits, 0, text);
    assert.deepEqual(byKey(back)[figma.key], figma, text);
  }
});

test("hand-typed Visits and Saved cells are ignored: the counters and the saved date stay exact", () => {
  const s = sheet();
  const row = rowOf(s.library, "Figma");
  row[col("Visits")] = "9000";
  row[col("Saved")] = "1999-01-01";
  const back = read(s.library);
  assert.deepEqual(byKey(back)[figma.key], figma);
  assert.equal(back.handEdits, 0);
});

test("a row whose machine cell was cleared keeps the page: no visit, date or name is lost", () => {
  const s = sheet();
  rowOf(s.library, "Figma")[5] = "";
  rowOf(s.library, "Nielsen Norman")[5] = "{ not json";
  const back = read(s.library);
  assert.equal(back.adopted, 2);
  assert.equal(back.records.length, 3);
  const m = byKey(merge(lib, back));
  // this computer still knows the page: everything it knew survives
  assert.deepEqual([m[figma.key].visitsBy, m[figma.key].visits, m[figma.key].savedAt, m[figma.key].name], [figma.visitsBy, 3, figma.savedAt, "Figma"]);
  assert.deepEqual([m[nng.key].name, m[nng.key].nameEditedAt, m[nng.key].savedAt], ["Nielsen Norman", nng.nameEditedAt, nng.savedAt]);
  // a computer that has never seen the page still gets it, with the name, category and day the row shows
  const other = byKey(merge({ records: [], tombstones: [] }, back))[figma.key];
  assert.deepEqual([other.name, other.category, other.subcategory, other.url, other.visits], ["Figma", "Product", "Design tool", "https://www.figma.com/", 0]);
  assert.equal(new Date(other.savedAt).toISOString().slice(0, 10), "2026-11-03");
  // and the next write gives the row its machine cell back
  assert.ok(rowOf(toSheet(merge(lib, back)).library, "Figma")[5].startsWith("{"));
});

test("a link pasted into a new row is adopted as a newly saved page", () => {
  const s = sheet();
  s.library.push(["", "linear.app/features"], ["My bank", "https://bank.example.com/login", "Product · Fintech"]);
  const back = read(s.library);
  assert.equal(back.adopted, 2);
  const linear = byKey(back)["https://linear.app/features"];
  assert.deepEqual([linear.url, linear.name, linear.visits, linear.savedAt, linear.editedAt, linear.categorySource], ["https://linear.app/features", "linear.app", 0, NOW, NOW, "rules"]);
  const bank = byKey(back)["https://bank.example.com/login"];
  assert.deepEqual([bank.name, bank.category, bank.subcategory, bank.categorySource], ["My bank", "Product", "Fintech", "user"]);
  assert.equal(merge(lib, back).records.length, 5);
});

test("a pasted link for a page that was deleted brings the page back", () => {
  const s = sheet();
  s.library.push(["Back again", "https://gone.example.com/"]);
  const merged = merge(lib, read(s.library));
  assert.deepEqual(merged.tombstones, []);
  const r = byKey(merged)[goneRec.key];
  assert.equal(r.name, "Back again");
  assert.equal(r.savedAt, goneRec.savedAt);
});

test("a row whose link was changed to another page: the new page is adopted and the old one is kept", () => {
  const s = sheet();
  rowOf(s.library, "Figma")[col("Link")] = "https://www.penpot.app/";
  const back = read(s.library);
  assert.equal(back.adopted, 1);
  assert.ok(!byKey(back)[figma.key]);
  const merged = byKey(merge(lib, back));
  assert.deepEqual(merged[figma.key], figma);
  assert.equal(merged["https://penpot.app/"].visits, 0);
});

test("a link cell that only differs in tracking leftovers or spelling is still the same row", () => {
  const s = sheet();
  rowOf(s.library, "Figma")[col("Link")] = "HTTPS://www.figma.com/?utm_source=phone";
  const back = read(s.library);
  assert.equal(back.adopted, 0);
  assert.deepEqual(byKey(back)[figma.key], figma);
});

test("a row copied by hand is one page, not two", () => {
  const s = sheet();
  s.library.push([...rowOf(s.library, "Figma")]);
  const back = read(s.library);
  assert.deepEqual({ records: back.records, tombstones: back.tombstones }, lib);
});

test("rows with text but no usable link are counted as skipped and change nothing", () => {
  const s = sheet();
  s.library.push(["just a note"], ["Bad", "not a link at all"], ["Chrome page", "chrome://extensions"]);
  const back = read(s.library);
  assert.equal(back.skipped, 3);
  assert.deepEqual({ records: back.records, tombstones: back.tombstones }, lib);
});

test("with the header row deleted, the columns are read where they were written", () => {
  const s = sheet();
  const body = s.library.slice(1);
  body[1][0] = "Figma renamed";
  body.push(["Pasted", "https://pasted.example.com/"]);
  const back = read(body);
  assert.equal(byKey(back)[figma.key].name, "Figma renamed");
  assert.equal(byKey(back)["https://pasted.example.com/"].name, "Pasted");
  assert.equal(back.records.length, 4);
});

test("the sync tab: a cleared or broken row, or no tab at all, only ever keeps pages", () => {
  const s = sheet();
  assert.deepEqual(read(s.library, null).tombstones, []);
  assert.deepEqual(read(s.library, [SYNC_HEADER, ["https://gone.example.com/", "2026-11-03T09:30:05.000Z", ""]]).tombstones, []);
  assert.deepEqual(read(s.library, [SYNC_HEADER, ["x", "y", '{"v":1,"k":"not a key","d":5}'], ["", "", "{oops"]]).tombstones, []);
  // a tombstone with only its key and time still deletes
  const bare = read(s.library, [["https://www.figma.com/", "", `{"v":1,"k":"https://figma.com/","d":${NOW}}`]]);
  assert.deepEqual(bare.tombstones, [{ key: figma.key, deletedAt: NOW, record: null }]);
  assert.equal(merge(lib, bare).records.length, 2);
});

test("machine cells with damaged numbers are repaired, not trusted", () => {
  const s = sheet();
  const row = rowOf(s.library, "Figma");
  const data = JSON.parse(row[5]);
  data.vb = { devA: 2, devB: "lots", devC: -1 };
  data.sa = "yesterday";
  data.ea = null;
  data.c = "Nope";
  row[5] = JSON.stringify(data);
  const r = byKey(read(s.library))[figma.key];
  assert.deepEqual(r.visitsBy, { devA: 2 });
  assert.equal(r.visits, 2);
  assert.ok(Number.isFinite(r.savedAt) && Number.isFinite(r.editedAt));
  // the broken category is replaced by the one the row itself still shows
  assert.deepEqual([r.category, r.subcategory], ["Product", "Design tool"]);
  // merged with a healthy copy, the healthy numbers win back
  assert.deepEqual(byKey(merge(lib, read(s.library)))[figma.key].visitsBy, figma.visitsBy);
});

test("sameCells compares what was read with what would be written", () => {
  const s = sheet();
  assert.equal(sameCells(asRead(s.library), s.library), true);
  assert.equal(sameCells([...asRead(s.library), [], [""]], s.library), true);
  const edited = asRead(s.library);
  edited[1][0] = "changed";
  assert.equal(sameCells(edited, s.library), false);
  assert.equal(sameCells(undefined, [LIBRARY_HEADER]), false);
});

test("generated libraries survive the trip through the sheet, and through a shuffled one", () => {
  let a = 12345;
  const r = () => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; };
  const names = ["Alpha", "=SUM(A1)", "0042", "  padded", "Ünïcode · dot", '"quoted"', "line\nbreak", "true"];
  for (let round = 0; round < 60; round++) {
    const records = [];
    const tombstones = [];
    for (let i = 0; i < 12; i++) {
      let x = rec(`https://s${i}.example.com/p?id=${Math.floor(r() * 3)}`, names[Math.floor(r() * names.length)], T0 + Math.floor(r() * 1e9), "dev" + Math.floor(r() * 3));
      for (let j = 0; j < 3; j++) {
        const t = T0 + Math.floor(r() * 2e9);
        x = r() < 0.5 ? countVisit(x, "dev" + Math.floor(r() * 3), t) : r() < 0.5 ? applyEdit(x, { name: names[Math.floor(r() * names.length)].trim() || "n" }, t) : applyEdit(x, { category: "Other", subcategory: "Docs" }, t);
      }
      if (r() < 0.25) tombstones.push({ key: x.key, deletedAt: after(T0, x.editedAt), record: r() < 0.5 ? x : null });
      else records.push(x);
    }
    const state = normalizeState({ records, tombstones });
    const s = toSheet(state);
    const body = s.library.slice(1);
    for (let i = body.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [body[i], body[j]] = [body[j], body[i]]; }
    const back = read([s.library[0], ...body], s.sync);
    assert.deepEqual({ records: back.records, tombstones: back.tombstones }, state, `round ${round}`);
    assert.equal(back.handEdits, 0);
  }
});

// ---- found in review ----

test("a very long link makes the round trip like any other, live or deleted", () => {
  const long = rec(`https://example.com/search?q=${"a".repeat(2100)}`, "Long link");
  const goneLong = rec(`https://example.com/gone?q=${"b".repeat(2100)}`, "Long and gone");
  const state = normalizeState({ records: [figma, long], tombstones: [{ key: goneLong.key, deletedAt: after(T0 + 5000, goneLong.editedAt), record: goneLong }] });
  const s = toSheet(state);
  const back = fromSheet({ library: asRead(s.library), sync: asRead(s.sync) }, NOW);
  assert.equal(back.skipped, 0);
  assert.deepEqual(normalizeState(back), state);
});

test("a page whose cells would not fit in a sheet cell is left out of the sheet, the same way every time", () => {
  const huge = rec(`https://example.com/x?q=${"a".repeat(30000)}`, "Huge");
  const goneHuge = rec(`https://example.com/y?q=${"b".repeat(30000)}`, "Huge and gone");
  const state = normalizeState({ records: [figma, huge], tombstones: [{ key: goneHuge.key, deletedAt: after(T0 + 5000, goneHuge.editedAt), record: goneHuge }] });
  const s = toSheet(state);
  assert.deepEqual(s.library.map((r) => r[0]), ["Site", "Figma"]);
  assert.equal(s.sync.length, 1);
  for (const row of [...s.library, ...s.sync]) for (const c of row) assert.ok(String(c).length <= 50000);
  // what is read back is written the same again: the row does not come and go
  const back = fromSheet({ library: asRead(s.library), sync: asRead(s.sync) }, NOW);
  assert.ok(sameCells(asRead(s.library), toSheet(merge(state, back), { order: back.order }).library));
});

test("a hand edit keeps the same stamp however often and whenever the row is read", () => {
  const s = sheet();
  rowOf(s.library, "Nielsen Norman")[col("Site")] = "Typed on phone";
  rowOf(s.library, "Typed on phone")[col("Category")] = "Blog · AI";
  const first = byKey(read(s.library, s.sync, NOW))[nng.key];
  const later = byKey(read(s.library, s.sync, NOW + 3600000))[nng.key];
  assert.deepEqual(later, first);
  assert.deepEqual([first.nameEditedAt, first.categoryEditedAt], [nng.nameEditedAt + 1, 1]);
  // so a rename or re-file made on the computer after the first read is not undone by reading the row again
  const mine = applyEdit(merge(lib, { records: [first], tombstones: [] }).records.find((r) => r.key === nng.key), { name: "Renamed here", category: "Product", subcategory: "Dev tool" }, NOW + 60000);
  const m = byKey(merge({ records: [mine], tombstones: [] }, read(s.library, s.sync, NOW + 3600000)))[nng.key];
  assert.deepEqual([m.name, m.category, m.subcategory], ["Renamed here", "Product", "Dev tool"]);
});

test("a category typed on a phone with a hyphen, slash or bullet is understood", () => {
  const s = sheet();
  for (const text of ["Blog - AI", "Blog / AI", "Blog • AI", "blog – ai", "Blog > AI", "Blog | AI", "Blog·AI"]) {
    rowOf(s.library, "Figma")[col("Category")] = text;
    const r = byKey(read(s.library))[figma.key];
    assert.deepEqual([r.category, r.subcategory, r.categorySource], ["Blog", "AI", "user"], text);
  }
});
