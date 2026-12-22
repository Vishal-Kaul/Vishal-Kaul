import { normalizeUrl } from "./url-key.js";
import { joinRecords } from "./sync-merge.js";

// The key is worked out from the URL, and the rules for that have changed (hash routes
// and ref= are now part of it). A record still filed under an older key would no longer
// be found when its page is opened, and would come back twice from its own export.
// Moves every such record to the key its URL gives today, folding it into an entry
// already there. Returns how many were moved; does nothing when all keys are current.
export async function rekey(store, now) {
  const all = await store.all();
  const byKey = new Map();
  const stale = [];
  for (const r of all) {
    const key = normalizeUrl(r.url);
    if (key && key !== r.key) stale.push([r, key]);
    else byKey.set(r.key, r);
  }
  if (!stale.length) return 0;
  const put = new Map();
  for (const [r, key] of stale) {
    const moved = { ...r, key };
    const there = put.get(key) || byKey.get(key);
    put.set(key, there ? { ...joinRecords(there, moved), updatedAt: now } : moved);
  }
  // Write before removing: stopping half-way leaves a spare copy, never a missing record.
  await store.putMany([...put.values()]);
  await store.remove(stale.map(([r]) => r.key).filter((k) => !put.has(k)));
  return stale.length;
}
