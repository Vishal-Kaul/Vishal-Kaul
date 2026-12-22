// Keeps the library on this computer and the one Google Sheet in step.
//
// The rules this file exists to keep:
//   - Saving never waits for Google. Reading and writing the sheet happen outside the
//     save queue; only the short local merge runs inside it.
//   - One sync at a time. A change that lands while one runs is picked up by the next.
//   - Nothing here deletes by absence. Pages leave only through tombstones, in
//     lib/mutations.js applyRemote.
//   - No network, no sign-in, Google busy: the library works as before and the sync
//     tries again later. Nothing is shown as a failure of the user's.
import { createAuth, realNet, SyncError } from "./google.js";
import { createSheets, sheetUrl } from "./sheets.js";
import { fromSheet, toSheet } from "../lib/sheet-rows.js";
import { applyRemote } from "../lib/mutations.js";
import { normalizeState } from "../lib/sync-merge.js";

export const SYNC_ALARM = "sync";
export const SYNC_PERIOD_MIN = 20;
// Set when a local change is waiting, in case the worker is put to sleep before its
// timer fires, and when a sync must be tried again.
export const SYNC_SOON_ALARM = "sync-soon";
export const SYNC_DEBOUNCE_MS = 8000;
export const SNAPSHOT_BEFORE_SYNC = "before-sync";
export const SNAPSHOT_KEEP_MS = 30 * 86400000;
const RETRY_MIN = [1, 2, 5, 10, 15];
// Fewer removals than this never pause a merge, however small the library.
export const PAUSE_AT = 10;
const MAX_ERROR = 80;

export function createSync({
  store,
  serial, // the worker's one queue for store writes
  session, // chrome.storage.session
  net = realNet(),
  now = Date.now,
  alarms = null, // chrome.alarms
  sleep,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  backup = null, // async (): writes a backup file; called before the first merge with a sheet
  notify = () => {}, // (status): tells any open page that the status changed
  debounceMs = SYNC_DEBOUNCE_MS,
}) {
  const auth = createAuth({ store, session, net, now, write: serial });
  const sheets = createSheets({ net, auth, ...(sleep ? { sleep } : {}) });
  let running = null;
  let again = false; // something changed while a sync was running
  let epoch = 0; // raised by connect and disconnect: a sync begun before must not write after
  let timer = null;
  let failures = 0;
  let synced = null; // the local library as of the last finished sync, to tell real changes from echoes
  let paused = null; // { removed, total } when a merge is waiting for the user's yes
  let joined = null; // { received, sent }: what this computer's first sync with its sheet did

  const setMeta = (patch) => serial(() => store.setMeta(patch));
  const local = async () => ({ records: await store.all(), tombstones: await store.tombstones() });
  const print = (state) => JSON.stringify(normalizeState(state));

  async function status() {
    const meta = await store.getMeta();
    const connected = !!meta.syncEmail;
    return {
      connected,
      email: meta.syncEmail || null,
      sheetId: connected ? meta.spreadsheetId || null : null,
      sheetUrl: connected ? sheetUrl(meta.spreadsheetId) : null,
      lastSyncAt: connected ? meta.lastSyncAt || null : null,
      // idle | syncing | offline | needs-reconnect | error
      state: !connected ? "idle" : running ? "syncing" : meta.syncState || "idle",
      error: connected && !running ? meta.lastSyncError || "" : "",
      paused: connected ? paused : null,
      joined: connected ? joined : null,
    };
  }
  const tell = async () => { try { notify(await status()); } catch { /* nobody is listening */ } };

  async function ensureAlarms() {
    if (!alarms) return;
    const connected = !!(await store.getMeta()).syncEmail;
    const have = await alarms.get(SYNC_ALARM);
    if (connected && !have) alarms.create(SYNC_ALARM, { periodInMinutes: SYNC_PERIOD_MIN, delayInMinutes: SYNC_PERIOD_MIN });
    if (!connected) { if (have) await alarms.clear(SYNC_ALARM); await alarms.clear(SYNC_SOON_ALARM); }
  }
  const soon = (minutes) => { try { alarms?.create(SYNC_SOON_ALARM, { delayInMinutes: minutes }); } catch { /* the periodic alarm still runs */ } };

  // The sheet to use: the remembered one if it is still there, else one this account
  // already has (made by another computer), else a new one.
  async function openSheet(remembered) {
    if (remembered && (await sheets.alive(remembered))) return remembered;
    return (await sheets.find()) || (await sheets.create());
  }

  async function cycle(mine, { force = false } = {}) {
    const stale = () => mine !== epoch;
    const meta = await store.getMeta();
    if (!meta.syncEmail) return;
    let id = await openSheet(meta.spreadsheetId);
    if (stale()) return;
    if (id !== meta.spreadsheetId) await setMeta({ spreadsheetId: id });
    let had;
    try {
      had = await sheets.read(id);
    } catch (e) {
      if (e.code !== "gone") throw e;
      // Deleted between the check and the read. A sheet that is gone says nothing about
      // the library: start a fresh one and put everything back.
      id = await openSheet(null);
      if (stale()) return;
      await setMeta({ spreadsheetId: id });
      had = await sheets.read(id);
    }
    if (stale()) return;
    const at = now();
    const remote = fromSheet(had, at);
    const first = meta.syncedSheetId !== id;
    const brings = remote.records.length + remote.tombstones.length > 0;
    // Before this computer's library is first merged with a sheet that has something in
    // it, a backup file is written as well (when backups are on). It waits for a
    // download, so it runs here, outside the save queue.
    if (first && brings && backup) { try { await backup(); } catch { /* the snapshot below does not depend on it */ } }
    if (stale()) return;

    // The only part inside the save queue: re-read the library as it is now (a save may
    // have landed while Google was answering), merge, write.
    const merged = await serial(async () => {
      if (stale()) return null;
      const mineNow = await local();
      const kept = await store.getSnapshot(SNAPSHOT_BEFORE_SYNC);
      if (first && brings && mineNow.records.length + mineNow.tombstones.length > 0) {
        // A copy of the library as it was, so the first merge can be undone. If an earlier
        // try stopped half-way, the copy it took is the true "before" and is kept.
        if (!(kept && kept.sheetId === id)) await store.putSnapshot(SNAPSHOT_BEFORE_SYNC, { at, sheetId: id, records: mineNow.records, tombstones: mineNow.tombstones });
      } else if (kept && at - kept.at > SNAPSHOT_KEEP_MS) {
        await store.removeSnapshot(SNAPSHOT_BEFORE_SYNC);
      }
      const result = await applyRemote(store, remote, at, {
        // A merge that would take away more than half of what is here waits for a yes.
        confirm: (s) => {
          if (force || s.removed < PAUSE_AT || s.removed * 2 <= mineNow.records.length) return true;
          paused = { removed: s.removed, total: mineNow.records.length };
          return false;
        },
      });
      if (!result.applied) return result;
      paused = null;
      if (first) await store.setMeta({ syncedSheetId: id });
      return result;
    });
    if (!merged || stale()) return;
    if (!merged.applied) throw new SyncError("paused", `paused: this would remove ${paused.removed} of ${paused.total} pages`);

    // Push only what differs from what was read. Rows keep the order the sheet has now.
    await sheets.write(id, toSheet(merged.state, { order: remote.order }), had);
    if (stale()) return;
    synced = print(merged.state);
    failures = 0;
    if (first) {
      const there = new Set(remote.records.map((r) => r.key));
      joined = { received: merged.added, sent: merged.state.records.filter((r) => !there.has(r.key)).length };
    }
    await serial(async () => { if (!stale()) await store.setMeta({ lastSyncAt: now(), lastSyncError: "", syncState: "idle" }); });
  }

  async function fail(e, mine) {
    if (mine !== epoch) return;
    synced = null; // so the retry really runs, even with nothing new here
    const code = e instanceof SyncError ? e.code : "bad";
    const state = code === "offline" ? "offline" : code === "auth" ? "needs-reconnect" : "error";
    const text = code === "offline" || code === "auth" || code === "busy" ? code : String(e?.message || e).slice(0, MAX_ERROR);
    await serial(async () => { if (mine === epoch) await store.setMeta({ syncState: state, lastSyncError: text }); });
    // Worth another try without the user: the network or Google will come back.
    if (code === "offline" || code === "busy") soon(RETRY_MIN[Math.min(failures++, RETRY_MIN.length - 1)]);
  }

  // Pull, merge, push. Resolves with the status afterwards; never throws.
  function syncNow(options) {
    if (running) {
      // A forced run must really run with the user's yes, after the one in progress.
      if (options?.force) return running.then(() => syncNow(options));
      again = true;
      return running;
    }
    const mine = epoch;
    running = (async () => {
      try {
        if (!(await store.getMeta()).syncEmail) return;
        await tell();
        try { await cycle(mine, options); } catch (e) { await fail(e, mine).catch(() => {}); }
      } catch { /* storage trouble: the next trigger tries again */ }
    })().then(async () => {
      running = null;
      const redo = again;
      again = false;
      await tell();
      if (redo) schedule();
      return status();
    });
    return running;
  }

  function schedule() {
    if (timer) clearTimer(timer);
    timer = setTimer(() => { timer = null; return onQuiet(); }, debounceMs);
    soon(0.5);
  }

  // The debounce ran out. A sync is only worth it if the library really differs from
  // what the last sync left (the sync's own writes also arrive here as changes).
  async function onQuiet() {
    try {
      if (!(await store.getMeta()).syncEmail) return;
      if (running) { again = true; return; }
      if (synced !== null && synced === print(await local())) { try { await alarms?.clear(SYNC_SOON_ALARM); } catch { /* fine */ } return; }
      syncNow();
    } catch { /* the periodic alarm will try */ }
  }

  const api = {
    auth,
    sheets,
    status,
    syncNow,
    // Resolves when no sync is running or about to re-run.
    async settled() { while (running) await running; },

    // Call after any change to pages or tombstones. Cheap; safe to call when not connected.
    async noteLocalChange() {
      try {
        if (!(await store.getMeta()).syncEmail) return;
        if (running) { again = true; return; }
        schedule();
      } catch { /* the periodic alarm will try */ }
    },

    // chrome.alarms.onAlarm
    onAlarm(name) {
      if (name === SYNC_ALARM) return syncNow();
      if (name === SYNC_SOON_ALARM) return onQuiet();
      return null;
    },

    // Browser start: keep the timer alive and catch up.
    async start() {
      await ensureAlarms();
      if ((await store.getMeta()).syncEmail) syncNow();
    },

    async connect(given) {
      const r = await auth.connect(given);
      if (!r.ok) return { ...(await status()), ok: false, error: r.error };
      epoch++;
      synced = null;
      paused = null;
      joined = null;
      failures = 0;
      await api.settled();
      await ensureAlarms();
      syncNow(); // not awaited: the page shows "syncing" and hears when it is done
      return { ...(await status()), ok: true };
    },

    async disconnect() {
      epoch++;
      if (timer) { clearTimer(timer); timer = null; }
      again = false;
      synced = null;
      paused = null;
      joined = null;
      await auth.disconnect();
      await ensureAlarms();
      await tell();
      return status();
    },

    // chrome.runtime.onMessage. Returns a promise for the answer, or null when the
    // message is not for the sync.
    handleMessage(msg) {
      switch (msg?.type) {
        case "sync-status": return status();
        case "sync-connect": return api.connect(msg.token ? { token: msg.token, expiresIn: msg.expiresIn } : undefined);
        case "sync-disconnect": return api.disconnect();
        case "sync-now": return syncNow({ force: msg.force === true });
        default: return null;
      }
    },
  };
  return api;
}
