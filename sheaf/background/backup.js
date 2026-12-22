import { toJson } from "../lib/csv.js";
import { PRODUCT_NAME } from "../lib/config.js";

export const BACKUP_ALARM = "weekly-backup";
export const BACKUP_PERIOD_MIN = 10080;
// Until the first backup exists, try once a day (and at FIRST_BACKUP_SAVES pages).
export const FIRST_BACKUP_ALARM = "first-backup";
export const FIRST_BACKUP_PERIOD_MIN = 1440;
export const FIRST_BACKUP_SAVES = 20;
const KEEP = 4;
const DOWNLOAD_TIMEOUT_MS = 25000;

function dateStamp(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Starts the download and resolves with its id once Chrome reports it complete.
// Throws when it cannot start, is interrupted, or does not finish in time.
async function downloadAndWait(downloads, options, timeoutMs) {
  const seen = new Map(); // events can arrive before download() has returned the id
  let settle = null;
  const onChanged = (delta) => {
    if (!delta.state) return;
    seen.set(delta.id, delta.state.current);
    settle?.();
  };
  downloads.onChanged.addListener(onChanged);
  let id;
  let timer;
  try {
    id = await downloads.download(options);
    if (id == null) throw new Error("Download did not start");
    const [item] = await downloads.search({ id });
    if (item?.state && !seen.has(id)) seen.set(id, item.state);
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
    for (;;) {
      const state = seen.get(id);
      if (state === "complete") return id;
      if (state === "interrupted") throw new Error("Download interrupted");
      const next = new Promise((resolve) => { settle = resolve; });
      if ((await Promise.race([next, deadline])) === "timeout") {
        try { await downloads.cancel(id); } catch { /* already finished or gone */ }
        throw new Error("Download timed out");
      }
    }
  } finally {
    clearTimeout(timer);
    downloads.onChanged.removeListener(onChanged);
  }
}

export async function runBackup(store, downloads, now, { timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const records = await store.all();
  const meta = await store.getMeta();
  if (!records.length) return { status: "skipped", reason: "empty" };
  // A library that lost more than half its rows is skipped once, so one bad week cannot
  // push the last good backup out. A deliberate clean-up is backed up on the next run.
  if (meta.lastBackupCount && records.length < meta.lastBackupCount / 2 && meta.backupSkippedAt == null) {
    await store.setMeta({ backupSkippedAt: now, backupSkippedCount: records.length });
    return { status: "skipped", reason: "shrunk" };
  }
  let id;
  try {
    id = await downloadAndWait(downloads, {
      url: "data:application/json;charset=utf-8," + encodeURIComponent(toJson(records, now)),
      filename: `${PRODUCT_NAME}/${PRODUCT_NAME.toLowerCase()}-spare-copy-${dateStamp(now)}.json`,
      conflictAction: "uniquify",
      saveAs: false,
    }, timeoutMs);
  } catch (e) {
    await store.setMeta({ backupFailedAt: now });
    return { status: "failed", error: String(e?.message || e) };
  }
  // Only now is the new file safely on disk: record it, then drop the oldest.
  const all = [...(meta.backups || []), id];
  await store.setMeta({
    backups: all.slice(-KEEP), lastBackupAt: now, lastBackupCount: records.length,
    backupSkippedAt: null, backupSkippedCount: null, backupFailedAt: null,
  });
  for (const oldId of all.slice(0, Math.max(0, all.length - KEEP))) {
    try { await downloads.removeFile(oldId); } catch { /* file already gone */ }
    try { await downloads.erase({ id: oldId }); } catch { /* ignore */ }
  }
  return { status: "done", id };
}

export async function ensureAlarm(alarms, store) {
  if (!(await alarms.get(BACKUP_ALARM))) {
    alarms.create(BACKUP_ALARM, { periodInMinutes: BACKUP_PERIOD_MIN, delayInMinutes: BACKUP_PERIOD_MIN });
  }
  const first = await alarms.get(FIRST_BACKUP_ALARM);
  if ((await store.getMeta()).lastBackupAt) {
    if (first) await alarms.clear(FIRST_BACKUP_ALARM);
  } else if (!first) {
    alarms.create(FIRST_BACKUP_ALARM, { periodInMinutes: FIRST_BACKUP_PERIOD_MIN, delayInMinutes: FIRST_BACKUP_PERIOD_MIN });
  }
}

// True when a library with no backup yet has reached FIRST_BACKUP_SAVES pages.
export async function firstBackupDue(store) {
  const meta = await store.getMeta();
  if (!meta.settings.backup || meta.lastBackupAt || meta.backupFailedAt) return false;
  return (await store.all()).length >= FIRST_BACKUP_SAVES;
}
