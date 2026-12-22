import test from "node:test";
import assert from "node:assert/strict";
import { runBackup, ensureAlarm, firstBackupDue, BACKUP_ALARM, FIRST_BACKUP_ALARM } from "../background/backup.js";
import { createStore, memoryArea } from "../lib/store.js";
import { newRecord } from "../lib/records.js";

// `end` is what Chrome reports for the download afterwards: "complete", "interrupted", or
// null for a download that never finishes.
function fakeDownloads({ end = "complete", late = false } = {}) {
  let id = 0;
  const listeners = new Set();
  const states = new Map();
  const log = { downloads: [], removed: [], erased: [], cancelled: [], listeners };
  return {
    log,
    onChanged: {
      addListener: (f) => listeners.add(f),
      removeListener: (f) => listeners.delete(f),
    },
    async download(o) {
      log.downloads.push(o);
      const mine = ++id;
      states.set(mine, "in_progress");
      const finish = () => {
        if (!end) return;
        states.set(mine, end);
        for (const f of [...listeners]) f({ id: mine, state: { previous: "in_progress", current: end } });
      };
      if (late) setTimeout(finish, 5); else finish(); // "late": after download() has resolved
      return mine;
    },
    async search(q) { return states.has(q.id) ? [{ id: q.id, state: states.get(q.id) }] : []; },
    async cancel(i) { log.cancelled.push(i); },
    async removeFile(i) { log.removed.push(i); },
    async erase(q) { log.erased.push(q.id); },
  };
}
function fakeAlarms() {
  const map = new Map();
  return {
    map,
    async get(name) { return map.get(name); },
    create(name, info) { map.set(name, info); },
    async clear(name) { return map.delete(name); },
  };
}
async function seeded(n) {
  const s = createStore(memoryArea());
  for (let i = 0; i < n; i++) await s.put(newRecord({ url: `https://a.com/${i}`, name: "n", category: "Blog", subcategory: "Design", categorySource: "rules" }, 1));
  return s;
}
const T = new Date(2026, 10, 24, 12).getTime();

test("writes Sheaf/sheaf-spare-copy-DATE.json and records meta", async () => {
  const s = await seeded(3), d = fakeDownloads();
  assert.equal((await runBackup(s, d, T)).status, "done");
  const o = d.log.downloads[0];
  assert.equal(o.filename, "Sheaf/sheaf-spare-copy-2026-11-24.json");
  assert.equal(o.conflictAction, "uniquify");
  assert.equal(o.saveAs, false);
  assert.ok(o.url.startsWith("data:application/json;charset=utf-8,"));
  const m = await s.getMeta();
  assert.deepEqual(m.backups, [1]);
  assert.equal(m.lastBackupAt, T);
});

test("skips when library is empty", async () => {
  const s = await seeded(0), d = fakeDownloads();
  assert.equal((await runBackup(s, d, T)).status, "skipped");
  assert.equal(d.log.downloads.length, 0);
});

test("skips when fewer than half the rows of the last backup", async () => {
  const s = await seeded(3), d = fakeDownloads();
  await s.setMeta({ lastBackupCount: 10, backups: [1] });
  assert.equal((await runBackup(s, d, T)).status, "skipped");
  assert.equal(d.log.downloads.length, 0);
});

test("the 5th backup removes the 1st", async () => {
  const s = await seeded(3), d = fakeDownloads();
  for (let i = 0; i < 5; i++) await runBackup(s, d, T + i);
  assert.deepEqual(d.log.removed, [1]);
  assert.deepEqual(d.log.erased, [1]);
  assert.deepEqual((await s.getMeta()).backups, [2, 3, 4, 5]);
});

test("a shrink skip is recorded, and the next run at the same size writes the backup", async () => {
  const s = await seeded(3), d = fakeDownloads();
  await s.setMeta({ lastBackupCount: 10, backups: [1] });
  assert.equal((await runBackup(s, d, T)).status, "skipped");
  const m = await s.getMeta();
  assert.equal(m.backupSkippedAt, T);
  assert.equal(m.backupSkippedCount, 3);
  assert.equal((await runBackup(s, d, T + 1)).status, "done");
  const after = await s.getMeta();
  assert.equal(after.lastBackupCount, 3);
  assert.equal(after.backupSkippedAt, null);
  assert.equal(d.log.downloads.length, 1);
});

test("after one shrink skip the next run always backs up, even if the library grew", async () => {
  const s = await seeded(4), d = fakeDownloads();
  await s.setMeta({ lastBackupCount: 10, backupSkippedAt: T, backupSkippedCount: 3 });
  assert.equal((await runBackup(s, d, T + 1)).status, "done");
  assert.equal(d.log.downloads.length, 1);
  const m = await s.getMeta();
  assert.equal(m.backupSkippedAt, null);
  assert.equal(m.lastBackupCount, 4);
});

test("success is recorded only once the download reaches complete", async () => {
  const s = await seeded(3), d = fakeDownloads({ late: true });
  const run = runBackup(s, d, T);
  await new Promise((r) => setTimeout(r, 1));
  assert.equal((await s.getMeta()).lastBackupAt, null);
  assert.equal((await run).status, "done");
  assert.equal((await s.getMeta()).lastBackupAt, T);
  assert.equal(d.log.listeners.size, 0);
});

test("an interrupted download is a failed backup: nothing rotates, the failure is recorded", async () => {
  const s = await seeded(3), d = fakeDownloads({ end: "interrupted" });
  await s.setMeta({ backups: [91, 92, 93, 94], lastBackupAt: 5, lastBackupCount: 3 });
  assert.equal((await runBackup(s, d, T)).status, "failed");
  const m = await s.getMeta();
  assert.deepEqual(m.backups, [91, 92, 93, 94]);
  assert.equal(m.lastBackupAt, 5);
  assert.equal(m.backupFailedAt, T);
  assert.deepEqual(d.log.removed, []);
  assert.equal(d.log.listeners.size, 0);
});

test("a download that never finishes times out as failed and is cancelled", async () => {
  const s = await seeded(3), d = fakeDownloads({ end: null });
  assert.equal((await runBackup(s, d, T, { timeoutMs: 20 })).status, "failed");
  assert.deepEqual(d.log.cancelled, [1]);
  assert.equal((await s.getMeta()).backupFailedAt, T);
});

test("a download that cannot start is a failed backup", async () => {
  const s = await seeded(3), d = fakeDownloads();
  d.download = async () => { throw new Error("no downloads"); };
  assert.equal((await runBackup(s, d, T)).status, "failed");
  assert.equal((await s.getMeta()).backupFailedAt, T);
});

test("a good backup clears an earlier failure", async () => {
  const s = await seeded(3), d = fakeDownloads();
  await s.setMeta({ backupFailedAt: 5 });
  assert.equal((await runBackup(s, d, T)).status, "done");
  assert.equal((await s.getMeta()).backupFailedAt, null);
});

test("until the first backup exists a daily alarm runs beside the weekly one", async () => {
  const s = await seeded(1), a = fakeAlarms();
  await ensureAlarm(a, s);
  assert.deepEqual(a.map.get(BACKUP_ALARM), { periodInMinutes: 10080, delayInMinutes: 10080 });
  assert.deepEqual(a.map.get(FIRST_BACKUP_ALARM), { periodInMinutes: 1440, delayInMinutes: 1440 });
  await runBackup(s, fakeDownloads(), T);
  await ensureAlarm(a, s);
  assert.equal(a.map.has(FIRST_BACKUP_ALARM), false);
  assert.ok(a.map.has(BACKUP_ALARM));
});

test("the first backup is due at 20 saved pages, once, and only while backups are on", async () => {
  assert.equal(await firstBackupDue(await seeded(19)), false);
  const s = await seeded(20);
  assert.equal(await firstBackupDue(s), true);
  await s.setMeta({ settings: { backup: false } });
  assert.equal(await firstBackupDue(s), false);
  await s.setMeta({ settings: { backup: true }, backupFailedAt: T });
  assert.equal(await firstBackupDue(s), false); // the daily alarm retries, not every save
  await s.setMeta({ backupFailedAt: null, lastBackupAt: T });
  assert.equal(await firstBackupDue(s), false);
});
