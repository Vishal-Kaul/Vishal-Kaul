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
import { fromSheet, toSheet, sameCells } from "../lib/sheet-rows.js";
import { applyRemote, importRecords } from "../lib/mutations.js";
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
// After the first merge with a sheet, fewer removals than this never pause a merge,
// however small the library. The first merge asks before removing anything.
export const PAUSE_AT = 10;
const MAX_ERROR = 80;
// How many times one sync reads the sheet again because it changed under it.
const MAX_TURNS = 3;
const FAILURES_KEY = "syncFailures";
// A sign-in that did not go through is remembered for a short while, so the page that
// asked for it (the popup closes when Google's window opens) can say so when it is next open.
const CONNECT_FAILED_KEY = "syncConnectFailed";
export const CONNECT_NEWS_MS = 2 * 60000;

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
  timeoutMs, // how long one request to Google may take
}) {
  const auth = createAuth({ store, session, net, now, write: serial, ...(timeoutMs ? { timeoutMs } : {}) });
  const sheets = createSheets({ net, auth, ...(sleep ? { sleep } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
  let running = null;
  let again = false; // something changed while a sync was running
  let epoch = 0; // raised by connect and disconnect: a sync begun before must not write after
  let timer = null;
  let greet = false; // the next finished sync is the one the user is waiting for after Connect
  let synced = null; // the local library as of the last finished sync, to tell real changes from echoes
  let paused = null; // { removed, total } when a merge is waiting for the user's yes
  let joined = null; // { received, sent }: what this computer's first sync with its sheet did
  let connecting = null; // the sign-in under way, if any: Google's window is open

  const setMeta = (patch) => serial(() => store.setMeta(patch));
  const local = async () => ({ records: await store.all(), tombstones: await store.tombstones() });
  const print = (state) => JSON.stringify(normalizeState(state));

  // { error: "cancelled" | "offline" | "error", at } for a sign-in that failed a moment ago.
  async function connectFailed() {
    try {
      const f = (await session.get(CONNECT_FAILED_KEY))[CONNECT_FAILED_KEY];
      return f && now() - f.at < CONNECT_NEWS_MS && now() >= f.at ? f : null;
    } catch { return null; }
  }
  const setConnectFailed = async (error) => {
    try {
      if (error) await session.set({ [CONNECT_FAILED_KEY]: { error: error === "cancelled" || error === "offline" ? error : "error", at: now() } });
      else await session.remove(CONNECT_FAILED_KEY);
    } catch { /* the page that asked still gets its answer */ }
  };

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
      // true while Google's sign-in window is open, whichever page asked for it
      connecting: !!connecting,
      connectFailed: connecting ? null : await connectFailed(),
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

  // The sheet to use. Drive is asked every time for the oldest sheet with the library's
  // name, so two computers that each made one (connected in the same moment) end up on
  // the same one. If Drive lists none, the remembered sheet is used while it is still
  // there (it may have been renamed); otherwise a new one is made.
  async function openSheet(remembered) {
    const found = await sheets.find();
    if (found) return found;
    if (remembered && (await sheets.alive(remembered))) return remembered;
    return sheets.create();
  }

  const failed = async () => { try { return Number((await session.get(FAILURES_KEY))[FAILURES_KEY]) || 0; } catch { return 0; } };
  const setFailed = async (n) => { try { if (n) await session.set({ [FAILURES_KEY]: n }); else await session.remove(FAILURES_KEY); } catch { /* the count starts again */ } };

  // The local half of a sync, the only part inside the save queue: re-read the library
  // as it is now (a save may have landed while Google was answering), merge, write.
  // Returns applyRemote's result, or null when the connection changed meanwhile.
  async function mergeIn(remote, at, id, fresh, force, stale) {
    const brings = remote.records.length + remote.tombstones.length > 0;
    let backedUp = !backup;
    for (;;) {
      let wantsBackup = false;
      let first = false;
      const result = await serial(async () => {
        if (stale()) return null;
        const mineNow = await local();
        const kept = await store.getSnapshot(SNAPSHOT_BEFORE_SYNC);
        const out = await applyRemote(store, remote, at, {
          confirm: async (s) => {
            // The first time what a sheet holds changes this library, the library as it
            // was is kept first: a backup file (when backups are on) and a copy in storage.
            first = fresh && brings && s.changed > 0;
            // If an earlier try stopped half-way (or is waiting for a yes), the copy it took
            // is the true "before" and is kept; one from an older connection is replaced.
            const have = !!kept && kept.sheetId === id && at - kept.at <= SNAPSHOT_KEEP_MS;
            if (first && !have && !backedUp) { wantsBackup = true; return false; }
            if (first) {
              if (!have) await store.putSnapshot(SNAPSHOT_BEFORE_SYNC, { at, sheetId: id, records: mineNow.records, tombstones: mineNow.tombstones });
            } else if (kept && at - kept.at > SNAPSHOT_KEEP_MS) {
              await store.removeSnapshot(SNAPSHOT_BEFORE_SYNC);
            }
            // Removing pages waits for a yes: any at all the first time, and later a
            // merge that would take away more than half of what is here.
            const asks = s.removed > 0 && (first || (s.removed >= PAUSE_AT && s.removed * 2 > mineNow.records.length));
            if (force || !asks) return true;
            paused = { removed: s.removed, total: mineNow.records.length };
            return false;
          },
        });
        if (!out.applied) return out;
        paused = null;
        if (first) await store.setMeta({ syncedSheetId: id });
        return out;
      });
      if (!wantsBackup) return result;
      // The backup waits for a download, so it runs here, outside the save queue.
      try { await backup(); } catch { /* the copy in storage does not depend on it */ }
      backedUp = true;
      if (stale()) return null;
    }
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
    // True until something this sheet holds has changed this library once. A computer
    // that made the sheet stays "fresh" while only its own rows are in it.
    const fresh = meta.syncedSheetId !== id;
    let there = null; // the pages the sheet held when this sync began
    let received = 0;
    let merged;
    for (let turn = 1; ; turn++) {
      const at = now();
      const remote = fromSheet(had, at);
      there ??= new Set(remote.records.map((r) => r.key));
      merged = await mergeIn(remote, at, id, fresh, force, stale);
      if (!merged || stale()) return;
      if (!merged.applied) throw new SyncError("paused", `paused: this would remove ${paused.removed} of ${paused.total} pages`);
      received += merged.added;
      // Push only what differs from what was read. Rows keep the order the sheet has now.
      const wanted = toSheet(merged.state, { order: remote.order });
      if (sameCells(had.library, wanted.library) && sameCells(had.sync, wanted.sync)) break;
      // A person may have typed in the sheet, or another computer written to it, since it
      // was read. Look once more just before writing; if it changed, merge that in first,
      // so the write does not put old rows over new ones.
      if (turn < MAX_TURNS) {
        const latest = await sheets.read(id);
        if (stale()) return;
        if (!sameCells(latest.library, had.library) || !sameCells(latest.sync, had.sync)) { had = latest; continue; }
      }
      await sheets.write(id, wanted, had);
      break;
    }
    if (stale()) return;
    synced = print(merged.state);
    await setFailed(0);
    if (greet) {
      greet = false;
      const sent = merged.state.records.filter((r) => !there.has(r.key)).length;
      // a reconnect that moved nothing either way has nothing to say
      joined = received || sent ? { received, sent } : null;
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
    // Worth another try without the user: the network or Google will come back. The
    // count of tries is kept in the session, not in memory: the worker is stopped
    // between tries, and the wait must still grow.
    if (code === "offline" || code === "busy") {
      const n = await failed();
      await setFailed(n + 1);
      soon(RETRY_MIN[Math.min(n, RETRY_MIN.length - 1)]);
    }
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

    // One sign-in at a time: a second page that asks while Google's window is open gets
    // the answer of the first. The worker owns the whole of it, so the page that asked
    // may close meanwhile (the popup does); every open page hears how it went.
    connect(given) {
      connecting ??= (async () => {
        await setConnectFailed(null);
        // After a turn of the loop: by then `connecting` is set, and the pages hear it.
        Promise.resolve().then(tell);
        const r = await auth.connect(given);
        if (!r.ok) await setConnectFailed(r.error);
        return r;
      })().then(async (r) => {
        connecting = null;
        if (!r.ok) { await tell(); return { ...(await status()), ok: false, error: r.error }; }
        epoch++;
        synced = null;
        paused = null;
        joined = null;
        greet = true;
        await setFailed(0);
        await api.settled();
        await ensureAlarms();
        syncNow(); // not awaited: the page shows "syncing" and hears when it is done
        return { ...(await status()), ok: true };
      }, (e) => { connecting = null; throw e; });
      return connecting;
    },

    async disconnect() {
      epoch++;
      if (timer) { clearTimer(timer); timer = null; }
      again = false;
      synced = null;
      paused = null;
      joined = null;
      greet = false;
      await setFailed(0);
      await setConnectFailed(null);
      await auth.disconnect();
      await ensureAlarms();
      await tell();
      return status();
    },

    // Puts back every page this library had before a sheet first changed it. The pages
    // return the way an import brings them: stamped later than any delete, so they stay,
    // here and on the other computers. Nothing that was added since is taken away.
    // Resolves to { ok, added, updated }.
    async restore() {
      const r = await serial(async () => {
        const kept = await store.getSnapshot(SNAPSHOT_BEFORE_SYNC);
        if (!kept?.records) return { ok: false, added: 0, updated: 0 };
        return { ok: true, ...(await importRecords(store, { records: kept.records }, now())) };
      });
      if (r.ok) await api.noteLocalChange();
      return r;
    },

    // chrome.runtime.onMessage. Returns a promise for the answer, or null when the
    // message is not for the sync.
    handleMessage(msg) {
      switch (msg?.type) {
        case "sync-status": return status();
        // A page showed the person the sign-in that failed: no other page says it again.
        case "sync-connect-seen": return setConnectFailed(null).then(status);
        case "sync-connect": return api.connect(msg.token ? { token: msg.token, expiresIn: msg.expiresIn } : undefined);
        case "sync-disconnect": return api.disconnect();
        case "sync-now": return syncNow({ force: msg.force === true });
        case "sync-restore": return api.restore().then(async (r) => ({ ...(await status()), restored: r }));
        default: return null;
      }
    },
  };
  return api;
}
