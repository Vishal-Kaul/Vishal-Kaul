import { SCHEMA_VERSION } from "./config.js";
import { upgradeRecord } from "./records.js";

export const SNAPSHOT_BEFORE_V2 = "before-v2";
// The copy is a safety net for the upgrade itself; a month on it is only weight.
export const SNAPSHOT_KEEP_MS = 30 * 86400000;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Upgrades every stored record to today's shape, in place. Nothing is removed, so a run
// that stops half-way leaves a library that still works and finishes next time. Before the
// first record is rewritten, the library as it was is copied aside once.
export async function migrate(store, now) {
  const all = await store.all();
  const changed = [];
  for (const r of all) {
    const up = upgradeRecord(r);
    if (!same(up, r)) changed.push(up);
  }
  const kept = await store.getSnapshot(SNAPSHOT_BEFORE_V2);
  if (kept && !changed.length && now - kept.at > SNAPSHOT_KEEP_MS) await store.removeSnapshot(SNAPSHOT_BEFORE_V2);
  if (changed.length) {
    if (!kept) await store.putSnapshot(SNAPSHOT_BEFORE_V2, { at: now, records: all, tombstones: [] });
    await store.putMany(changed);
  }
  await store.deviceId();
  if ((await store.getMeta()).schemaVersion !== SCHEMA_VERSION) await store.setMeta({ schemaVersion: SCHEMA_VERSION });
  return { upgraded: changed.length };
}
