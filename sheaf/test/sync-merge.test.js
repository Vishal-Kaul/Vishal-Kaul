import test from "node:test";
import assert from "node:assert/strict";
import { merge, joinRecords, expireTombstones, newestDelete, normalizeState, TOMBSTONE_MS } from "../lib/sync-merge.js";
import { newRecord, applyEdit, countVisit, revive, upgradeRecord, after } from "../lib/records.js";

const DAY = 86400000;
const EMPTY = { records: [], tombstones: [] };
const rec = (url, now, dev, over = {}) =>
  ({ ...newRecord({ url, name: "Auto name", category: "Blog", subcategory: "Design", categorySource: "rules" }, now, dev), ...over });
const state = (records = [], tombstones = []) => normalizeState({ records, tombstones });
const del = (r, now) => ({ key: r.key, deletedAt: after(now, r.editedAt), record: r });
const one = (s) => { assert.equal(s.records.length, 1); return s.records[0]; };
const U = "https://example.com/a";

// ---- the named cases ----

test("both devices visit the same page: the counts add up, neither overwrites the other", () => {
  const start = rec(U, 100, "A");
  const onA = countVisit(countVisit(start, "A", 200), "A", 300);
  const onB = countVisit(start, "B", 250);
  const m = one(merge(state([onA]), state([onB])));
  assert.deepEqual(m.visitsBy, { A: 3, B: 1 });
  assert.equal(m.visits, 4);
  assert.equal(m.lastVisitedAt, 300);
});

test("one renames while the other counts visits: the name and every visit are kept", () => {
  const start = rec(U, 100, "A");
  const renamed = applyEdit(start, { name: "My name" }, 200);
  let visited = start;
  for (let t = 300; t < 800; t += 100) visited = countVisit(visited, "B", t); // all later than the rename
  const m = one(merge(state([renamed]), state([visited])));
  assert.equal(m.name, "My name");
  assert.deepEqual(m.visitsBy, { A: 1, B: 5 });
  assert.equal(m.visits, 6);
});

test("two renames: the later edit wins, whichever side it is on", () => {
  const start = rec(U, 100, "A");
  const early = applyEdit(start, { name: "Early" }, 200);
  const late = applyEdit(start, { name: "Late" }, 300);
  assert.equal(one(merge(state([early]), state([late]))).name, "Late");
  assert.equal(one(merge(state([late]), state([early]))).name, "Late");
});

test("a category the user chose beats an automatic one, even a newer automatic one", () => {
  const start = rec(U, 100, "A");
  const user = applyEdit(start, { category: "Product", subcategory: "Dev tool" }, 200);
  const ai = { ...start, category: "Service", subcategory: "Agency", categorySource: "ai", updatedAt: 900 };
  const m = one(merge(state([ai]), state([user])));
  assert.deepEqual([m.category, m.subcategory, m.categorySource], ["Product", "Dev tool", "user"]);
  // and between two user choices the later one wins
  const later = applyEdit(start, { category: "Other", subcategory: "Resource" }, 300);
  assert.equal(one(merge(state([user]), state([later]))).category, "Other");
  // a rename on one side does not carry its automatic category over the user's choice
  const renamedLater = applyEdit(start, { name: "X" }, 999);
  const both = one(merge(state([user]), state([renamedLater])));
  assert.deepEqual([both.name, both.category, both.categorySource], ["X", "Product", "user"]);
});

test("one deletes, the other edits LATER: the edit brings the page back, with its history", () => {
  const start = countVisit(rec(U, 100, "A"), "A", 150);
  const a = state([], [del(start, 500)]);
  const b = state([applyEdit(start, { name: "Kept" }, 600)]);
  for (const m of [merge(a, b), merge(b, a)]) {
    assert.deepEqual(m.tombstones, []);
    const r = one(m);
    assert.deepEqual([r.name, r.visits, r.savedAt], ["Kept", 2, 100]);
  }
});

test("one deletes, the other edited EARLIER: the page stays deleted", () => {
  const start = rec(U, 100, "A");
  const a = state([], [del(start, 500)]);
  const b = state([applyEdit(start, { name: "Too early" }, 400)]);
  for (const m of [merge(a, b), merge(b, a)]) {
    assert.deepEqual(m.records, []);
    assert.equal(m.tombstones.length, 1);
    assert.equal(m.tombstones[0].deletedAt, 500);
    assert.equal(m.tombstones[0].record.name, "Too early"); // kept inside the tombstone, not thrown away
  }
});

test("visits alone never bring a deleted page back", () => {
  const start = rec(U, 100, "A");
  const a = state([], [del(start, 500)]);
  const b = state([countVisit(countVisit(start, "B", 600), "B", 700)]);
  const m = merge(a, b);
  assert.deepEqual(m.records, []);
  assert.equal(m.tombstones[0].record.visits, 3);
});

test("saving a deleted page again brings it back: the newer of save and delete wins", () => {
  const start = rec(U, 100, "A");
  const tomb = del(start, 500);
  const saved = state([revive(start, tomb.deletedAt, 700)]);
  assert.equal(merge(state([], [tomb]), saved).records.length, 1);
  // a delete made after that save wins again
  const again = del(saved.records[0], 800);
  assert.equal(merge(saved, state([], [again])).records.length, 0);
});

test("the same page saved independently on two devices becomes one page", () => {
  const onA = countVisit(rec("https://example.com/a?utm_source=x", 300, "A", { name: "Alpha" }), "A", 350);
  const onB = rec("https://example.com/a", 200, "B", { name: "Beta" });
  assert.equal(onA.key, onB.key);
  const m = one(merge(state([onA]), state([onB])));
  assert.equal(m.savedAt, 200); // earliest
  assert.deepEqual(m.visitsBy, { A: 2, B: 1 });
  assert.equal(m.visits, 3);
  assert.equal(m.url, "https://example.com/a");
  assert.deepEqual(one(merge(state([onB]), state([onA]))), m);
});

test("a row missing on one side is never a delete", () => {
  const a = state([rec(U, 100, "A"), rec("https://example.com/b", 100, "A")]);
  const b = state([rec(U, 100, "A")]);
  assert.equal(merge(a, b).records.length, 2);
  assert.equal(merge(b, a).records.length, 2);
  assert.equal(merge(a, EMPTY).records.length, 2);
});

test("a tombstone older than 90 days is dropped; a newer one is kept", () => {
  const start = rec(U, 100, "A");
  const now = 1000 * DAY;
  const old = { key: U, deletedAt: now - 91 * DAY, record: start };
  const fresh = { key: "https://example.com/b", deletedAt: now - 89 * DAY, record: null };
  assert.equal(TOMBSTONE_MS, 90 * DAY);
  const s = state([rec("https://example.com/c", 100, "A")], [old, fresh]);
  // counted from the newest delete either copy knows of, never from a clock
  assert.equal(newestDelete(s, null, state([], [{ key: "https://example.com/z", deletedAt: now, record: null }])), now);
  assert.equal(newestDelete(s), now - 89 * DAY);
  const out = expireTombstones(s, now);
  assert.deepEqual(out.tombstones.map((t) => t.key), ["https://example.com/b"]);
  assert.equal(out.records.length, 1);
  // until it expires it still holds: merging does not look at the clock
  assert.equal(merge(s, state([start])).records.length, 1);
  // after it expired, a device that was away and still has the page brings the page back: never a silent loss
  assert.equal(merge(out, state([start])).records.length, 2);
});

test("tombstones with nothing inside still merge", () => {
  const bare = { key: U, deletedAt: 500 };
  const m = merge(state([], [bare]), state([rec(U, 100, "A")]));
  assert.deepEqual(m.records, []);
  assert.equal(m.tombstones[0].record.savedAt, 100);
  assert.deepEqual(merge(state([], [bare]), EMPTY).tombstones, [{ key: U, deletedAt: 500, record: null }]);
});

test("records of the older shape merge without losing a visit", () => {
  const v1 = { key: U, url: U, name: "Old", category: "Blog", subcategory: "Design", categorySource: "rules", visits: 9, savedAt: 50, lastVisitedAt: 60, updatedAt: 60 };
  const m = one(merge({ records: [v1], tombstones: [] }, state([rec(U, 100, "A")])));
  assert.equal(m.visits, 10);
  assert.equal(m.savedAt, 50);
});

// ---- the three properties, over generated histories ----

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];
function shuffle(r, list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

const URLS = Array.from({ length: 8 }, (_, i) => `https://site${i}.example.com/page`);
const NAMES = ["Alpha", "Beta", "Gamma", "Delta", "alpha", ""];
const CATS = [["Blog", "Design"], ["Product", "Dev tool"], ["Service", "Agency"], ["Other", "Resource"], ["Portfolio", "Designer"]];

// One simulated install: a library, its tombstones, and a clock that may run fast or slow.
function device(id, skew) {
  return { id, skew, records: new Map(), tombstones: new Map() };
}
const snapshot = (d) => normalizeState({ records: [...d.records.values()], tombstones: [...d.tombstones.values()] });
function load(d, s) {
  d.records = new Map(s.records.map((x) => [x.key, x]));
  d.tombstones = new Map(s.tombstones.map((x) => [x.key, x]));
}
// What the extension itself does on one device, one user action at a time.
function act(r, d, clock) {
  const now = clock + d.skew;
  const url = pick(r, URLS);
  const key = newRecord({ url }, 0).key;
  const cur = d.records.get(key);
  const roll = r();
  if (!cur) {
    if (roll < 0.7) {
      const t = d.tombstones.get(key);
      const fresh = rec(url + (r() < 0.3 ? "?utm_source=n" : ""), now, d.id, { name: pick(r, NAMES) });
      d.records.set(key, t ? revive(t.record ? countVisit(t.record, d.id, now) : fresh, t.deletedAt, now) : fresh);
      d.tombstones.delete(key);
    }
    return;
  }
  if (roll < 0.45) d.records.set(key, countVisit(cur, d.id, now));
  else if (roll < 0.6) d.records.set(key, applyEdit(cur, { name: pick(r, NAMES) }, now));
  else if (roll < 0.75) { const [c, s] = pick(r, CATS); d.records.set(key, applyEdit(cur, { category: c, subcategory: s }, now)); }
  else if (roll < 0.83) { const [c, s] = pick(r, CATS); if (cur.categorySource !== "user") d.records.set(key, { ...cur, category: c, subcategory: s, categorySource: "ai", updatedAt: now }); }
  else { d.tombstones.set(key, del(cur, now)); d.records.delete(key); }
}
// A history: devices act on their own and now and then sync with each other.
function history(seed, count, steps) {
  const r = rng(seed);
  const devices = Array.from({ length: count }, (_, i) => device("dev" + i, Math.floor((r() - 0.5) * 4000)));
  let clock = 10000;
  for (let i = 0; i < steps; i++) {
    clock += 1 + Math.floor(r() * 500);
    const d = pick(r, devices);
    if (r() < 0.12) {
      const other = pick(r, devices);
      const m = merge(snapshot(d), snapshot(other));
      load(d, m);
      if (r() < 0.5) load(other, m);
    } else act(r, d, clock);
  }
  return { r, states: devices.map(snapshot) };
}
function checkInvariants(s) {
  const keys = new Set();
  for (const x of s.records) {
    assert.ok(!keys.has(x.key)); keys.add(x.key);
    assert.equal(x.visits, Object.values(x.visitsBy).reduce((a, n) => a + n, 0), "visits is the sum of the counters");
    assert.deepEqual(upgradeRecord(x), x);
    assert.ok(x.editedAt >= x.nameEditedAt && x.editedAt >= x.categoryEditedAt);
  }
  for (const t of s.tombstones) {
    assert.ok(!keys.has(t.key), "a page is either live or deleted, never both"); keys.add(t.key);
    if (t.record) assert.ok(t.record.editedAt < t.deletedAt);
  }
}

for (const count of [2, 3]) {
  test(`merge is commutative, associative and idempotent over generated histories (${count} devices)`, () => {
    let nonTrivial = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { r, states } = history(seed * 7919 + count, count, 60);
      const [a, b] = states;
      const c = states[2] ?? history(seed * 104729, 2, 40).states[0];
      for (const s of [a, b, c]) checkInvariants(s);
      if (JSON.stringify(a) !== JSON.stringify(b)) nonTrivial++;

      const ab = merge(a, b);
      checkInvariants(ab);
      assert.deepEqual(ab, merge(b, a), `commutative, seed ${seed}`);
      assert.deepEqual(merge(ab, c), merge(a, merge(b, c)), `associative, seed ${seed}`);
      assert.deepEqual(merge(a, a), a, `idempotent, seed ${seed}`);
      assert.deepEqual(merge(ab, a), ab, `merging the same thing in again changes nothing, seed ${seed}`);
      assert.deepEqual(merge(ab, b), ab);

      // any order, any grouping, any number of repeats: the same library comes out
      const all = merge(merge(a, b), c);
      for (let round = 0; round < 4; round++) {
        const order = shuffle(r, [a, b, c, a, b, c, pick(r, [a, b, c])]);
        let acc = EMPTY;
        for (const s of order) acc = r() < 0.5 ? merge(acc, s) : merge(s, acc);
        assert.deepEqual(acc, all, `shuffled and repeated merges, seed ${seed}`);
      }
      // nothing saved anywhere is missing unless a tombstone accounts for it
      const out = new Set([...all.records, ...all.tombstones].map((x) => x.key));
      for (const s of [a, b, c]) for (const x of s.records) assert.ok(out.has(x.key));
      // and no device's visit count ever goes down
      for (const s of [a, b, c]) for (const x of s.records) {
        const m = all.records.find((y) => y.key === x.key) ?? all.tombstones.find((t) => t.key === x.key).record;
        for (const [id, n] of Object.entries(x.visitsBy)) assert.ok(m.visitsBy[id] >= n);
        assert.ok(m.savedAt <= x.savedAt);
      }
    }
    assert.ok(nonTrivial > 250, "the generated devices really do differ");
  });
}

test("devices that read, merge and write one shared copy in any order end up the same", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const { r, states } = history(seed * 31337, 3, 80);
    const locals = states.map((s) => s);
    let sheet = EMPTY;
    // each device syncs at random moments, some more often than others
    for (let i = 0; i < 12; i++) {
      const d = Math.floor(r() * 3);
      sheet = locals[d] = merge(locals[d], sheet);
    }
    for (let d = 0; d < 3; d++) sheet = locals[d] = merge(locals[d], sheet); // one full round
    for (let d = 0; d < 3; d++) locals[d] = merge(locals[d], sheet);
    const want = merge(merge(states[0], states[1]), states[2]);
    for (const l of locals) assert.deepEqual(l, want, `seed ${seed}`);
    assert.deepEqual(sheet, want);
  }
});

test("joinRecords is itself commutative, associative and idempotent on single records", () => {
  const r = rng(42);
  const make = () => {
    let x = rec(U + (r() < 0.5 ? "?utm_medium=z" : ""), 1000 + Math.floor(r() * 50), pick(r, ["A", "B", "C"]), { name: pick(r, NAMES) });
    for (let i = 0; i < 4; i++) {
      const now = 1000 + Math.floor(r() * 50); // a narrow range, so equal timestamps are common
      const roll = r();
      if (roll < 0.4) x = countVisit(x, pick(r, ["A", "B", "C"]), now);
      else if (roll < 0.7) x = applyEdit(x, { name: pick(r, NAMES) }, now);
      else { const [c, s] = pick(r, CATS); x = applyEdit(x, { category: c, subcategory: s }, now); }
    }
    return x;
  };
  for (let i = 0; i < 2000; i++) {
    const [a, b, c] = [make(), make(), make()];
    assert.deepEqual(joinRecords(a, b), joinRecords(b, a));
    assert.deepEqual(joinRecords(joinRecords(a, b), c), joinRecords(a, joinRecords(b, c)));
    assert.deepEqual(joinRecords(a, a), joinRecords(a, joinRecords(a, a)));
    assert.deepEqual(joinRecords(joinRecords(a, b), b), joinRecords(a, b));
  }
});
