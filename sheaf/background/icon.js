const sizes = [16, 32, 48, 128];
// Leading slash: the worker lives in /background/, and a relative path fails to fetch.
export const paths = (kind) => Object.fromEntries(sizes.map((s) => [s, `/assets/icons/${kind}-${s}.png`]));

const DONE_MS = 2000;
const ERROR_MS = 1500;
let doneTimer = null;
let errorTimer = null;
let doneTab = null; // tab showing the done icon right now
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

export async function showFor(tabId, record) {
  if (tabId == null || tabId === doneTab) return;
  if (record) {
    await Promise.all([setIcon(tabId, "saved"), setBadge(tabId, badgeText(record.visits), "#1C1B18")]);
  } else {
    await Promise.all([setIcon(tabId, "idle"), setBadge(tabId, "")]);
  }
}

async function showCurrent() {
  const now = await activeTabId();
  if (now != null) await showFor(now, await resolver(now).catch(() => null));
  return now;
}

export async function flashDone() {
  const tabId = await activeTabId();
  clearTimeout(doneTimer);
  doneTab = tabId ?? null;
  await setIcon(tabId, "done");
  doneTimer = setTimeout(async () => {
    doneTab = null;
    if (tabId == null) await setIcon(null, "idle");
    await showCurrent();
  }, DONE_MS);
}

export async function flashError() {
  const tabId = await activeTabId();
  clearTimeout(errorTimer);
  await setBadge(tabId, "✕", "#A8321D");
  errorTimer = setTimeout(async () => {
    if (tabId == null) await setBadge(null, "");
    const now = await showCurrent();
    // The mark was put on `tabId`; clear it there even if another tab is active now.
    if (tabId != null && now !== tabId && tabId !== doneTab) await showFor(tabId, await resolver(tabId).catch(() => null));
  }, ERROR_MS);
}
