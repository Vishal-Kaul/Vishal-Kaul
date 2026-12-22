import { isSaveable, normalizeUrl, displayLink } from "./url-key.js";
import { newRecord, countVisit, revive } from "./records.js";
import { categorizeByRules, cleanName, pdfName } from "./categorize.js";
import { DEFAULT_SUB } from "./categories.js";

export const MAX_NAME = 200;

export async function savePage(store, { url, signals = null }, now) {
  if (!isSaveable(url)) return { status: "unsaveable" };
  const key = normalizeUrl(url);
  const existing = await store.get(key);
  if (existing) return { status: "exists", record: existing };
  const deviceId = await store.deviceId();
  // A page deleted earlier comes back as it was, and the save outranks the delete.
  const gone = await store.getTombstone(key);
  if (gone?.record?.key === key) {
    const record = revive(countVisit(gone.record, deviceId, now), gone.deletedAt, now);
    await store.put(record);
    await store.removeTombstones([key]);
    return { status: "saved", record };
  }
  const { category, subcategory } = signals
    ? categorizeByRules(signals)
    : { category: "Other", subcategory: DEFAULT_SUB.Other };
  const record = newRecord(
    {
      url,
      name: (signals ? cleanName(signals) : pdfName(url) || displayLink(url)).slice(0, MAX_NAME),
      category,
      subcategory,
      categorySource: "rules",
    },
    now,
    deviceId,
  );
  if (gone) record.editedAt = revive(record, gone.deletedAt, now).editedAt;
  await store.put(record);
  if (gone) await store.removeTombstones([key]);
  return { status: "saved", record };
}
