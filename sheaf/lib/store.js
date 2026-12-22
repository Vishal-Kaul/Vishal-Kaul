const PAGE = "page:";
// A deleted page leaves a tombstone: { key, deletedAt, record }. `record` is the page as it
// was (or null when unknown), so a delete can be taken back and merges stay exact.
const GONE = "gone:";
const SNAP = "snapshot:";
const META = "meta";
const clone = (v) => JSON.parse(JSON.stringify(v));

function metaDefaults() {
  // An install that has never been migrated counts as version 1; lib/migrate.js raises it.
  return { schemaVersion: 1, settings: { backup: true }, lastBackupAt: null, backups: [] };
}

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => (b % 36).toString(36)).join("");
}

export function createStore(area) {
  let deviceId = null;
  return {
    async get(key) {
      const r = (await area.get(PAGE + key))[PAGE + key];
      return r ? clone(r) : null;
    },
    async put(rec) {
      await area.set({ [PAGE + rec.key]: clone(rec) });
    },
    async putMany(recs) {
      if (!recs.length) return;
      const items = {};
      for (const r of recs) items[PAGE + r.key] = clone(r);
      await area.set(items);
    },
    async remove(keys) {
      await area.remove(keys.map((k) => PAGE + k));
    },
    // The pages stored under `keys` right now: Map of key -> record, absent when not there.
    async getMany(keys) {
      const out = new Map();
      if (!keys.length) return out;
      const got = await area.get(keys.map((k) => PAGE + k));
      for (const k of keys) if (got[PAGE + k]) out.set(k, clone(got[PAGE + k]));
      return out;
    },
    async all() {
      const everything = await area.get(null);
      return Object.keys(everything)
        .filter((k) => k.startsWith(PAGE))
        .map((k) => clone(everything[k]));
    },
    async getTombstone(key) {
      const t = (await area.get(GONE + key))[GONE + key];
      return t ? clone(t) : null;
    },
    async tombstones() {
      const everything = await area.get(null);
      return Object.keys(everything)
        .filter((k) => k.startsWith(GONE))
        .map((k) => clone(everything[k]));
    },
    async putTombstones(list) {
      if (!list.length) return;
      const items = {};
      for (const t of list) items[GONE + t.key] = clone({ key: t.key, deletedAt: t.deletedAt, record: t.record ?? null });
      await area.set(items);
    },
    async removeTombstones(keys) {
      if (keys.length) await area.remove(keys.map((k) => GONE + k));
    },
    // A named copy of the library, taken before something that rewrites all of it.
    async putSnapshot(name, data) {
      await area.set({ [SNAP + name]: clone(data) });
    },
    async removeSnapshot(name) {
      await area.remove(SNAP + name);
    },
    async getSnapshot(name) {
      const s = (await area.get(SNAP + name))[SNAP + name];
      return s ? clone(s) : null;
    },
    // A random name for this install, made once. It labels this computer's visit counter.
    async deviceId() {
      if (deviceId) return deviceId;
      const stored = (await this.getMeta()).deviceId;
      if (stored) return (deviceId = stored);
      const id = randomId();
      await this.setMeta({ deviceId: id });
      return (deviceId = id);
    },
    async getMeta() {
      const stored = (await area.get(META))[META] || {};
      const d = metaDefaults();
      return clone({ ...d, ...stored, settings: { ...d.settings, ...(stored.settings || {}) } });
    },
    async setMeta(patch) {
      const cur = await this.getMeta();
      const next = { ...cur, ...patch };
      if (patch.settings) next.settings = { ...cur.settings, ...patch.settings };
      await area.set({ [META]: clone(next) });
    },
  };
}

// In-memory fake with the chrome.storage.local contract (promise-returning).
export function memoryArea() {
  const data = new Map();
  return {
    async get(keys) {
      const out = {};
      if (keys === null || keys === undefined) {
        for (const [k, v] of data) out[k] = clone(v);
        return out;
      }
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      for (const k of list) {
        if (data.has(k)) out[k] = clone(data.get(k));
        else if (keys && typeof keys === "object" && !Array.isArray(keys)) out[k] = keys[k];
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, clone(v));
    },
    async remove(keys) {
      for (const k of typeof keys === "string" ? [keys] : keys) data.delete(k);
    },
  };
}
