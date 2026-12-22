import { createStore } from "../lib/store.js";
import { savePage } from "../lib/save.js";
import { onTabUrl, onTabRemoved, seedState } from "../lib/visits.js";
import { newRecord } from "../lib/records.js";
import { normalizeUrl, isSaveable } from "../lib/url-key.js";
import { categorizeByRules } from "../lib/categorize.js";
import { rekey } from "../lib/rekey.js";
import { migrate } from "../lib/migrate.js";
import { readPage } from "../content/read-page.js";
import { readWithTimeout, signalsFor, closeSavedTab } from "../lib/save-tab.js";
import * as icon from "./icon.js";
import { getShortcut } from "../shared/shortcut.js";
import { toastFor } from "../lib/toast.js";
import { refineWithAi } from "./ai-bridge.js";
import { runBackup, ensureAlarm, firstBackupDue, BACKUP_ALARM, FIRST_BACKUP_ALARM } from "./backup.js";
import { createSync } from "../sync/engine.js";
import { realNet } from "../sync/google.js";

const store = createStore(chrome.storage.local);
const STATE_KEY = "tabState";
const FILING_READ_MS = 700; // how long the popup's category line waits for the page

// One serial queue for every store mutation (saves and visit counting).
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

async function readState() {
  return (await chrome.storage.session.get(STATE_KEY))[STATE_KEY] || {};
}
async function writeState(state) {
  await chrome.storage.session.set({ [STATE_KEY]: state });
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

function readSignals(tab, ms) {
  return readWithTimeout(async () => {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readPage,
      injectImmediately: true, // do not wait for a slow page to finish loading
    });
    return res?.result ?? null;
  }, ms);
}

// `override` is a test-only seam: headless Playwright cannot press the extension
// shortcut, so activeTab is never granted and executeScript is refused. The real
// command path always calls saveActive() with no argument.
//   override.signals: use these instead of reading the page
//   override.tabId:   save this tab instead of the active one
async function saveActive(override) {
  const tab = override?.tabId != null ? await chrome.tabs.get(override.tabId).catch(() => null) : await activeTab();
  if (!tab) {
    icon.flashError();
    return { status: "unsaveable" };
  }
  const read = override && "signals" in override ? override.signals : await readSignals(tab);
  const signals = signalsFor(tab, read);
  const url = signals?.url || tab.url || "";
  const result = await serial(() => savePage(store, { url, signals }, Date.now()));
  if (result.status !== "saved" && result.status !== "exists") {
    icon.flashError();
    return { status: result.status };
  }
  if (result.status === "saved") {
    refineWithAi(result.record.key, signals, { store, serial });
    firstBackupDue(store).then((due) => due && backupNow()).catch((e) => console.error(e));
  }
  // The tab may have moved on while the page was being read: re-read it and
  // close it only if it still shows the page that is now in the library.
  const closed = await closeSavedTab(chrome.tabs, tab.id, result.record.key);
  if (closed === "moved") refreshIcon(tab.id);
  else icon.flashDone();
  showToast(toastFor(result.status, closed, result.record), closed === "pinned" ? tab.id : null, tab.windowId).catch(() => {});
  return { status: result.status, tab: closed };
}

// Tells the user what just happened, on the tab now in front (the saved one is
// gone). Pages Chrome keeps extensions out of (New Tab, chrome://) show nothing;
// the toolbar icon's done mark still does.
async function showToast(toast, tabId, windowId) {
  if (!toast) return;
  if (tabId == null) {
    await new Promise((r) => setTimeout(r, 120)); // let Chrome bring the next tab forward
    tabId = (await chrome.tabs.query({ active: true, windowId }))[0]?.id;
  }
  if (tabId == null) return;
  const msg = { type: "sheaf-toast", ...toast };
  try {
    await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
  } catch {
    // A page opened before the extension was installed has no listener yet.
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content/key.js"] });
    await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
  }
}

async function recordForTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const key = normalizeUrl(tab.url || "");
    return key ? await store.get(key) : null;
  } catch {
    return null;
  }
}

async function refreshIcon(tabId) {
  await icon.showFor(tabId, await recordForTab(tabId));
}
icon.setResolver(recordForTab);

// `tabId` is a test/popup seam; normally the popup targets the active tab.
const popupTab = (tabId) => (tabId == null ? activeTab() : chrome.tabs.get(tabId).catch(() => null));

// Answers at once, from what Chrome and the library already know: the popup never
// waits on the page itself.
async function stateForActive(tabId) {
  const tab = await popupTab(tabId);
  const url = tab?.url || "";
  const title = tab?.title || "";
  const key = normalizeUrl(url);
  const record = key ? await store.get(key) : null;
  if (record) return { saved: true, record, title, url };
  return { saved: false, title, url };
}

// How the page would be filed if it were saved now, by the same rules a save uses.
// Only from what the page itself says: when it does not answer in time there is no
// answer (null), never a guess from the title that a save might then contradict.
async function filingForActive(tabId, url) {
  const tab = await popupTab(tabId);
  if (!tab || !isSaveable(tab.url || "") || (url && tab.url !== url)) return null;
  const read = await readSignals(tab, FILING_READ_MS);
  const signals = read && signalsFor(tab, read);
  return signals ? categorizeByRules(signals) : null;
}

function countVisit(tabId, url) {
  return serial(async () => {
    const state = await readState();
    const { state: next } = await onTabUrl(state, tabId, url, Date.now(), store);
    await writeState(next);
  }).then(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.active) await refreshIcon(tabId);
  });
}

chrome.commands.onCommand.addListener((command) => {
  if (command !== "save-and-close") return;
  saveActive().catch((e) => {
    console.error(e);
    icon.flashError();
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if ((changeInfo.url || changeInfo.status === "complete") && (changeInfo.url || tab.url)) {
    countVisit(tabId, changeInfo.url || tab.url);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  refreshIcon(tabId);
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  serial(async () => {
    const state = await readState();
    if (removedTabId in state) {
      state[addedTabId] = state[removedTabId];
      delete state[removedTabId];
      await writeState(state);
    }
  }).catch((e) => console.error(e));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serial(async () => writeState(onTabRemoved(await readState(), tabId)));
});

const seed = () => serial(async () => writeState(seedState(await chrome.tabs.query({}))));
// Records filed under an older form of the key move to today's (see lib/rekey.js).
const rekeyStored = () => serial(() => rekey(store, Date.now()));
// Records saved by an earlier version are brought to today's shape first (see lib/migrate.js).
const migrateStored = () => serial(() => migrate(store, Date.now()));
const setup = () => {
  migrateStored().catch((e) => console.error(e));
  rekeyStored().catch((e) => console.error(e));
  seed();
  ensureAlarm(chrome.alarms, store).catch((e) => console.error(e));
  // After the two above are queued: the sync's merge goes through the same queue.
  sync.start().catch((e) => console.error(e));
};
chrome.runtime.onStartup.addListener(setup);
chrome.runtime.onInstalled.addListener(setup);
// Pages already open at install have no key listener yet: give them one.
chrome.runtime.onInstalled.addListener(async () => {
  for (const tab of await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] })) {
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content/key.js"] }).catch(() => {});
  }
});

// Not in the serial queue: a backup waits for its download to finish, and a save
// must never wait behind that. One backup at a time.
let backingUp = null;
function backupNow() {
  backingUp ??= (async () => {
    try {
      if (!(await store.getMeta()).settings.backup) return { status: "skipped", reason: "off" };
      const result = await runBackup(store, chrome.downloads, Date.now());
      if (result.status === "done") await ensureAlarm(chrome.alarms, store); // retires the first-backup alarm
      return result;
    } finally {
      backingUp = null;
    }
  })();
  return backingUp;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== BACKUP_ALARM && alarm.name !== FIRST_BACKUP_ALARM) return;
  backupNow().catch((e) => console.error(e));
});

// Sync with the user's Google Sheet (sync/engine.js). Optional: until "Connect Google" is
// pressed none of this makes a request. Google is only ever talked to outside the save
// queue; the local merge is the one step that goes through serial().
const net = realNet();
const sync = createSync({
  store,
  serial,
  session: chrome.storage.session,
  net,
  alarms: chrome.alarms,
  backup: () => backupNow(),
  notify: (status) => { chrome.runtime.sendMessage({ type: "sync-changed", status }).catch(() => {}); },
});

chrome.alarms.onAlarm.addListener((alarm) => {
  Promise.resolve(sync.onAlarm(alarm.name)).catch((e) => console.error(e));
});

// Any change to pages or tombstones, from the worker or the library page, syncs a few
// seconds later.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !Object.keys(changes).some((k) => k.startsWith("page:") || k.startsWith("gone:"))) return;
  sync.noteLocalChange();
});

// Only the extension's own pages may drive the sync, not a script running in a web page.
const fromOwnPage = (sender) => sender?.id === chrome.runtime.id && String(sender.url || "").startsWith(chrome.runtime.getURL(""));

// The library may delete, import or edit records: refresh the active tab's icon.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !Object.keys(changes).some((k) => k.startsWith("page:"))) return;
  activeTab().then((tab) => tab && refreshIcon(tab.id)).catch(() => {});
});

// The page-level keys count only while Chrome's own shortcut is unassigned.
const pageKeysActive = async () => (await getShortcut(chrome.commands, {})) === null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (typeof msg?.type === "string" && msg.type.startsWith("sync-")) {
    const answer = fromOwnPage(sender) ? sync.handleMessage(msg) : null;
    if (!answer) return false;
    answer.then(sendResponse, (e) => { console.error(e); sendResponse({ ok: false, error: "error" }); });
    return true;
  }
  if (msg?.type === "page-shortcut-active") {
    pageKeysActive().then((active) => sendResponse({ active }));
    return true;
  }
  if (msg?.type === "page-shortcut") {
    // Always the tab the keys were pressed in, never "the active tab": if that tab
    // is already gone, nothing else may be saved or closed in its place.
    const tabId = sender?.tab?.id;
    if (tabId == null) return false;
    pageKeysActive()
      .then((active) => active && saveActive({ tabId }))
      .catch((e) => { console.error(e); icon.flashError(); });
    return false;
  }
  if (msg?.type === "save-active") {
    saveActive().then(sendResponse, (e) => {
      console.error(e);
      icon.flashError();
      sendResponse({ status: "error" });
    });
    return true;
  }
  if (msg?.type === "state-for-active") {
    stateForActive(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "filing-for-active") {
    filingForActive(msg.tabId, msg.url).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg?.type === "open-library") {
    chrome.runtime.openOptionsPage();
  }
  return false;
});

// Test hook only; reachable solely from the extension's own worker context.
// useGoogle swaps the two doors to Google (fetch and identity) for a test's fake.
self.__sheaf = { saveActive, store, newRecord, icon, backupNow, rekeyStored, migrateStored, sync, useGoogle: (transport) => Object.assign(net, transport) };
