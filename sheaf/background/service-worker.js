import { createStore } from "../lib/store.js";
import { savePage } from "../lib/save.js";
import { onTabUrl, onTabRemoved, seedState } from "../lib/visits.js";
import { newRecord } from "../lib/records.js";
import { normalizeUrl } from "../lib/url-key.js";
import { rekey } from "../lib/rekey.js";
import { readPage } from "../content/read-page.js";
import { readWithTimeout, signalsFor, closeSavedTab } from "../lib/save-tab.js";
import * as icon from "./icon.js";
import { needsShortcutSetup } from "../shared/shortcut.js";
import { refineWithAi } from "./ai-bridge.js";
import { runBackup, ensureAlarm, firstBackupDue, BACKUP_ALARM, FIRST_BACKUP_ALARM } from "./backup.js";

const store = createStore(chrome.storage.local);
const STATE_KEY = "tabState";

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

function readSignals(tab) {
  return readWithTimeout(async () => {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readPage,
      injectImmediately: true, // do not wait for a slow page to finish loading
    });
    return res?.result ?? null;
  });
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
  return { status: result.status, tab: closed };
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
async function stateForActive(tabId) {
  const tab = tabId == null ? await activeTab() : await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url || "";
  const title = tab?.title || "";
  const key = normalizeUrl(url);
  const record = key ? await store.get(key) : null;
  return record ? { saved: true, record, title, url } : { saved: false, title, url };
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
const setup = () => { rekeyStored().catch((e) => console.error(e)); seed(); ensureAlarm(chrome.alarms, store).catch((e) => console.error(e)); };
chrome.runtime.onStartup.addListener(setup);
chrome.runtime.onInstalled.addListener(setup);
// A fresh install that Chrome left without a shortcut opens the library once, where
// the "Set a shortcut" link is; with the key assigned, nothing opens.
chrome.runtime.onInstalled.addListener(async (details) => {
  if (await needsShortcutSetup(details)) chrome.tabs.create({ url: chrome.runtime.getURL("library/library.html") });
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

// The library may delete, import or edit records: refresh the active tab's icon.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !Object.keys(changes).some((k) => k.startsWith("page:"))) return;
  activeTab().then((tab) => tab && refreshIcon(tab.id)).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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
  if (msg?.type === "open-library") {
    chrome.runtime.openOptionsPage();
  }
  return false;
});

// Test hook only; reachable solely from the extension's own worker context.
self.__sheaf = { saveActive, store, newRecord, icon, backupNow, rekeyStored };
