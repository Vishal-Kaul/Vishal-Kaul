const sizes = [16, 32, 48, 128];
// Leading slash: the worker lives in /background/, and a relative path fails to fetch.
export const paths = (kind) => Object.fromEntries(sizes.map((s) => [s, `/assets/icons/${kind}-${s}.png`]));

const DONE_MS = 2000;
const ERROR_MS = 1500;
let doneTimer = null;
let errorTimer = null;
let doneTab = null; // tab showing the done icon right now
let errorTab = null; // tab showing the error mark right now
let resolver = async () => null; // tabId -> record|null, supplied by the worker

export function setResolver(fn) {
  resolver = fn;
}

async function activeTabId() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab?.id;
  } catch {
    return undefined;
  }
}

// Every icon and badge call stands alone: one failing (tab closed meanwhile,
// icon file unreadable) must not stop the others.
async function quiet(call) {
  try {
    await call();
  } catch {
    // ignore
  }
}
const target = (tabId) => (tabId == null ? {} : { tabId });
const setIcon = (tabId, kind) => quiet(() => chrome.action.setIcon({ ...target(tabId), path: paths(kind) }));
const setBadge = (tabId, text, color) =>
  Promise.all([
    color ? quiet(() => chrome.action.setBadgeBackgroundColor({ ...target(tabId), color })) : null,
    quiet(() => chrome.action.setBadgeText({ ...target(tabId), text })),
  ]);

export const badgeText = (visits) => (visits > 99 ? "99+" : String(visits));

// Icon changes run one after another, so a redraw that started before a mark went up
// cannot land after it and wipe it.
let queue = Promise.resolve();
const inOrder = (fn) => (queue = queue.then(fn, fn));

// The done icon and the error mark each stay for their full time: a tab update or a
// library write in the meantime must not wipe them. Their timers restore the tab.
async function paint(tabId, record) {
  if (tabId == null || tabId === doneTab || tabId === errorTab) return;
  if (record) {
    await Promise.all([setIcon(tabId, "saved"), setBadge(tabId, badgeText(record.visits), "#1C1B18")]);
  } else {
    await Promise.all([setIcon(tabId, "idle"), setBadge(tabId, "")]);
  }
}
export const showFor = (tabId, record) => inOrder(() => paint(tabId, record));

async function showCurrent() {
  const now = await activeTabId();
  if (now != null) await showFor(now, await resolver(now).catch(() => null));
  return now;
}

export function flashDone() {
  return inOrder(async () => {
    const tabId = await activeTabId();
    clearTimeout(doneTimer);
    doneTab = tabId ?? null;
    await setIcon(tabId, "done");
    doneTimer = setTimeout(async () => {
      doneTab = null;
      if (tabId == null) await inOrder(() => setIcon(null, "idle"));
      await showCurrent();
    }, DONE_MS);
  });
}

export function flashError() {
  return inOrder(async () => {
    const tabId = await activeTabId();
    clearTimeout(errorTimer);
    const earlier = errorTab;
    errorTab = tabId ?? null;
    await setBadge(tabId, "✕", "#A8321D");
    // A mark still up on another tab loses its timer here: put that tab back now.
    if (earlier != null && earlier !== errorTab) await paint(earlier, await resolver(earlier).catch(() => null));
    errorTimer = setTimeout(async () => {
      errorTab = null;
      if (tabId == null) await inOrder(() => setBadge(null, ""));
      const now = await showCurrent();
      // The mark was put on `tabId`; clear it there even if another tab is active now.
      if (tabId != null && now !== tabId) await showFor(tabId, await resolver(tabId).catch(() => null));
    }, ERROR_MS);
  });
}
