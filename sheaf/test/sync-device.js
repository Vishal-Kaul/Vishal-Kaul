// One simulated computer for the sync tests: its own storage, session, save queue and
// timers, talking to a shared fake Google.
import { createStore, memoryArea } from "../lib/store.js";
import { createSync } from "../sync/engine.js";
import { savePage } from "../lib/save.js";
import { onTabUrl } from "../lib/visits.js";
import { applyEdit } from "../lib/records.js";
import { deletePages } from "../lib/mutations.js";
import { normalizeState } from "../lib/sync-merge.js";
import { normalizeUrl } from "../lib/url-key.js";

export function makeClock(start = Date.UTC(2026, 11, 1, 9)) {
  let t = start;
  return { now: () => t, tick: (ms = 1000) => (t += ms), set: (v) => (t = v) };
}

export function fakeAlarms() {
  const list = new Map();
  return {
    list,
    create(name, info) { list.set(name, { name, ...info }); },
    async get(name) { return list.get(name); },
    async clear(name) { return list.delete(name); },
  };
}

export function makeDevice(fake, clock, { net = fake.transport, backup, ...more } = {}) {
  const area = memoryArea();
  const session = memoryArea();
  const store = createStore(area);
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const alarms = fakeAlarms();
  const timers = [];
  const slept = [];
  const notes = [];
  const sync = createSync({
    store, serial, session, net, now: clock.now, alarms, backup,
    sleep: async (ms) => { slept.push(ms); },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => { if (id) timers[id - 1] = null; },
    notify: (status) => notes.push(status),
    ...more,
  });
  const dev = {
    area, session, store, serial, alarms, timers, slept, notes, sync,
    // what the user does on this computer; each goes through the save queue as in the worker
    async save(url, title = "A page") { clock.tick(); const r = await serial(() => savePage(store, { url, signals: { url, title } }, clock.now())); await sync.noteLocalChange(); return r; },
    async visit(url) { clock.tick(); await serial(() => onTabUrl({}, 1, url, clock.now(), store)); await sync.noteLocalChange(); },
    async edit(url, change) {
      clock.tick();
      await serial(async () => { const r = await store.get(normalizeUrl(url)); if (r) await store.put(applyEdit(r, change, clock.now())); });
      await sync.noteLocalChange();
    },
    async remove(url) { clock.tick(); await serial(() => deletePages(store, [normalizeUrl(url)], clock.now())); await sync.noteLocalChange(); },
    async state() { return normalizeState({ records: await store.all(), tombstones: await store.tombstones() }); },
    async keys() { return (await store.all()).map((r) => r.key).sort(); },
    async syncNow(opts) { clock.tick(); return sync.syncNow(opts); },
    // runs the debounce timer that a local change set, as if its seconds had passed
    async fireTimers() {
      for (let i = 0; i < timers.length; i++) { const t = timers[i]; timers[i] = null; if (t) await t.fn(); }
      await sync.settled();
    },
  };
  return dev;
}
