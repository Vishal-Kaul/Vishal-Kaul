import test from "node:test";
import assert from "node:assert/strict";
import { rekey } from "../lib/rekey.js";
import { createStore, memoryArea } from "../lib/store.js";
import { newRecord } from "../lib/records.js";

const mk = (url, over = {}) =>
  ({ ...newRecord({ url, name: "A", category: "Blog", subcategory: "Design", categorySource: "rules" }, 1000), ...over });

test("records stored under an older key form move to the key their URL gives today", async () => {
  const store = createStore(memoryArea());
  // as the version before hash routes and ref= were kept stored them
  const ref = mk("https://github.com/o/repo?ref=producthunt", { key: "https://github.com/o/repo", visits: 9, category: "Product", subcategory: "Dev tool", categorySource: "user" });
  const hash = mk("https://example.com/app#/projects/alpha", { key: "https://example.com/app", visits: 3 });
  const fine = mk("https://fine.example.com/");
  await store.putMany([ref, hash, fine]);

  assert.equal(await rekey(store, 5000), 2);
  const all = await store.all();
  assert.deepEqual(all.map((r) => r.key).sort(), [
    "https://example.com/app#/projects/alpha", "https://fine.example.com/", "https://github.com/o/repo?ref=producthunt",
  ]);
  const moved = all.find((r) => r.key === "https://github.com/o/repo?ref=producthunt");
  assert.deepEqual({ ...moved, key: ref.key }, ref); // nothing but the key changed
  assert.equal(await rekey(store, 6000), 0); // and it only happens once
});

test("an old-key record folds into the entry already saved under the new key", async () => {
  const store = createStore(memoryArea());
  const old = mk("https://example.com/a?ref=hn", { key: "https://example.com/a", visits: 12, savedAt: 100, name: "Old", category: "Product", subcategory: "Dev tool", categorySource: "user" });
  const again = mk("https://example.com/a?ref=hn", { visits: 1, savedAt: 900, name: "New" });
  await store.putMany([old, again]);
  assert.equal(await rekey(store, 5000), 1);
  const all = await store.all();
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].key, all[0].visits, all[0].savedAt, all[0].category, all[0].categorySource], ["https://example.com/a?ref=hn", 12, 100, "Product", "user"]);
});

test("a record whose own key is still right, and one whose URL cannot be keyed, are left alone", async () => {
  const store = createStore(memoryArea());
  const plain = mk("https://example.com/a");
  const odd = mk("https://example.com/b", { url: "not a url" });
  await store.putMany([plain, odd]);
  assert.equal(await rekey(store, 5000), 0);
  assert.deepEqual((await store.all()).sort((a, b) => a.key.localeCompare(b.key)), [plain, odd]);
});
