import { PRODUCT_NAME } from "../lib/config.js";
import { MAIN } from "../lib/categories.js";
import { createStore } from "../lib/store.js";
import { applyEdit } from "../lib/records.js";
import { runQuery } from "../lib/query.js";
import { toCsv, toJson } from "../lib/csv.js";
import { readImport } from "../lib/merge.js";
import { deletePages, restorePages, importRecords } from "../lib/mutations.js";
import { createSelection } from "./selection.js";
import { el, renderHead, renderRow } from "./table.js";
import { BACKUP_ALARM, FIRST_BACKUP_ALARM } from "../background/backup.js";
import { shortcutLabel } from "../shared/shortcut.js";

const $ = (id) => document.getElementById(id);
const sep = () => el("span", { class: "sep", text: " · " });
const store = createStore(chrome.storage.local);
const selection = createSelection();
const UNDO_MS = 5000;

const state = { search: "", tab: "All", sortKey: "savedAt", sortDir: "desc", page: 1 };
let records = [];
let result = null;
let editingKey = null;
let lastClicked = null;
let undo = null; // { records, timer, restoring, failed }: deletes that can still be undone
let flash = null; // { text, timer } transient notice
let meta = { settings: { backup: true }, lastBackupAt: null };
let nextBackupAt = null; // when the next scheduled backup runs, if known
let aiStatus = "unavailable"; // unavailable | downloadable | downloading | hidden
let aiProgress = 0;
let aiDismissed = false;
let writeChain = Promise.resolve();

// Writes from this page run one after another.
const enqueue = (fn) => (writeChain = writeChain.then(fn, fn));

async function load() {
  records = await store.all();
  const keys = new Set(records.map((r) => r.key));
  selection.remove(selection.keys().filter((k) => !keys.has(k)));
  render();
}

function render() {
  result = runQuery(records, state);
  state.page = result.page;
  $("search").placeholder = !records.length ? "Search saved sites" : `Search ${records.length} saved ${records.length === 1 ? "site" : "sites"}`;

  // Tabs are built once and then updated, so a pressed tab keeps focus and its place.
  const tabs = $("tabs");
  if (!tabs.children.length) {
    for (const t of ["All", ...MAIN]) {
      tabs.append(el("button", { type: "button", class: "tab", "data-tab": t, onclick: () => setTab(t) }, [
        t === "All" ? null : el("span", { class: "dot", style: `background: var(--cat-${t.toLowerCase()}-dot)` }),
        el("span", { class: "label", "data-label": t, text: t }),
        el("span", { class: "count" }),
      ]));
    }
  }
  for (const tab of tabs.children) {
    const active = state.tab === tab.dataset.tab;
    const n = result.counts[tab.dataset.tab];
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-pressed", String(active));
    const count = tab.querySelector(".count");
    count.textContent = String(n);
    count.classList.toggle("zero", n === 0);
  }
  // With nothing to count there is nothing to page through.
  const some = result.total > 0;
  const many = result.pageCount > 1;
  $("range").hidden = $("pager").hidden = !some;
  $("pager-bottom").hidden = !many;
  $("range").textContent = $("range-bottom").textContent = result.rangeText;
  $("prev").disabled = $("prev-bottom").disabled = result.page <= 1;
  $("next").disabled = $("next-bottom").disabled = result.page >= result.pageCount;

  const notice = $("notice");
  notice.hidden = !undo && !flash;
  if (undo) {
    const n = undo.records.length;
    const text = undo.failed ? "Couldn't restore — try again" : n === 1 ? "Deleted" : `${n} deleted`;
    if (undo.restoring) notice.replaceChildren("Restoring…");
    else notice.replaceChildren(text, sep(), el("button", { type: "button", id: "undo", text: "Undo", onclick: doUndo }));
  } else if (flash) {
    notice.replaceChildren(flash.text);
  }
  // Beside the tabs a long notice is cut short: the whole of it is in its tooltip.
  if (flash && !undo) notice.title = flash.text;
  else notice.removeAttribute("title");
  renderBackup();

  renderAiPrompt();

  const pageKeys = result.rows.map((r) => r.key);
  // The header row is rebuilt: remember which of its controls had the keyboard.
  const headFocus = $("thead").contains(document.activeElement) ? controlPath(document.activeElement) : null;
  renderHead($("thead"), {
    sortKey: state.sortKey, sortDir: state.sortDir, selection, pageKeys, total: result.total,
    handlers: {
      sort: setSort,
      headerCheck: () => {
        const s = selection.headerState(pageKeys);
        if (s === "page" || s === "all") selection.clear();
        else selection.selectPage(pageKeys);
        render();
      },
      bulkDelete: () => deleteKeys(selection.keys()),
      cancel: () => { selection.clear(); render(); },
      selectAll: () => { selection.selectAll(result.all.map((r) => r.key)); render(); },
    },
  });

  if (headFocus) ($("thead").querySelector(headFocus) ?? $("thead").querySelector(".cb")).focus();

  // A row that is being edited is never rebuilt by a redraw it did not ask for
  // (a notice timing out, an import finishing): what was typed stays, with its focus.
  const focused = $("tbody").contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused?.closest(".row")?.dataset.key;
  const focusAt = focusKey ? [...$("tbody").children].findIndex((n) => n.dataset.key === focusKey) : -1;
  const editor = editingKey === null ? null : rowNode(editingKey);
  const at = editor?.classList.contains("editing") ? result.rows.findIndex((r) => r.key === editingKey) : -1;
  // A row opened by a tap stays open when the rows are rebuilt.
  const openKey = $("tbody").querySelector(".row.open")?.dataset.key;
  const query = state.search.trim();
  if (query && result.total === 0) {
    // On a category tab the search may still match elsewhere: say which sites were looked at.
    const what = result.counts.All === 0 ? "saved" : state.tab;
    $("tbody").replaceChildren(el("div", { class: "row nomatch", role: "row" },
      el("div", { role: "cell", text: `No ${what} sites match “${query}”` })));
  } else if (at < 0) {
    $("tbody").replaceChildren(...result.rows.map(rowFor));
  } else {
    for (const n of [...$("tbody").children]) if (n !== editor) n.remove();
    editor.before(...result.rows.slice(0, at).map(rowFor));
    editor.after(...result.rows.slice(at + 1).map(rowFor));
  }
  if (openKey) rowNode(openKey)?.classList.add("open");
  // Rebuilding the rows must not drop keyboard focus back to the top of the page.
  if (focusKey && !$("tbody").contains(document.activeElement)) {
    const row = rowNode(focusKey);
    row?.querySelector(controlPath(focused))?.focus();
    if (row && !row.contains(document.activeElement)) focusRow(focusKey);
    // The row is gone (deleted): the row that took its place gets the focus, or Undo.
    if (!row) ($("tbody").children[Math.min(focusAt, result.rows.length - 1)]?.querySelector(".cb") ?? $("undo"))?.focus();
  }
  markTabOverflow();
  document.title = PRODUCT_NAME;
}

const DAY_MS = 86400000;
const shortDate = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });

function backupStatus() {
  if (meta.backupFailedAt) return "Last backup failed";
  if (meta.backupSkippedAt) return `Skipped ${shortDate(meta.backupSkippedAt)} (library shrank)`;
  if (meta.lastBackupAt) return `Last backup ${shortDate(meta.lastBackupAt)}`;
  if (nextBackupAt == null) return "";
  const days = Math.ceil((nextBackupAt - Date.now()) / DAY_MS);
  return days <= 0 ? "first backup today" : `first backup in ${days} ${days === 1 ? "day" : "days"}`;
}

const rowHandlers = {
  toggle(key, shift) {
    const pageKeys = result.rows.map((r) => r.key);
    if (shift && lastClicked && lastClicked !== key && pageKeys.includes(lastClicked)) selection.range(lastClicked, key, pageKeys);
    else selection.toggle(key);
    lastClicked = key;
    render();
  },
  copy: async (rec, btn) => {
    try { await navigator.clipboard.writeText(rec.url); btn.textContent = "Copied"; }
    catch { btn.textContent = "Copy failed"; }
    setTimeout(() => { btn.textContent = "Copy link"; }, 1200);
  },
  edit(key) { editingKey = key; swapRow(key); const i = document.querySelector(".edit-name"); i?.focus(); i?.select(); },
  async cancelEdit(key) { editingKey = null; await load(); focusRow(key); },
  saveEdit,
  remove: (key) => deleteKeys([key]),
};
// Finds the same control again after its row (or the header row) has been rebuilt.
function controlPath(node) {
  const cell = node.closest(".row > div")?.classList[0];
  if (node.classList[0]) return `.${cell} .${node.classList[0]}`;
  return node.closest(".c-link") ? ".c-link a" : `.${cell} ${node.tagName.toLowerCase()}`;
}
// The tab row scrolls sideways when it cannot fit: a fade on the right says there is more.
function markTabOverflow() {
  const t = $("tabs");
  t.classList.toggle("more", t.scrollLeft + t.clientWidth < t.scrollWidth - 1);
}
const rowFor = (r) => renderRow(r, { selected: selection.has(r.key), editing: editingKey === r.key, handlers: rowHandlers });
const rowNode = (key) => [...$("tbody").children].find((n) => n.dataset.key === key);
// Redraws one row and leaves the others alone, so a click that is already under way
// on another row still lands on the element it started on.
function swapRow(key) {
  const rec = records.find((r) => r.key === key);
  const node = rowNode(key);
  if (!rec || !node) return;
  // Keyboard focus inside the row stays in the row.
  const had = node.contains(document.activeElement) ? controlPath(document.activeElement) : null;
  const next = rowFor(rec);
  node.replaceWith(next);
  if (had) (next.querySelector(had) ?? next.querySelector(".cb")).focus();
}
const focusRow = (key) => rowNode(key)?.querySelector(".cb")?.focus();

// A full redraw between mouse-down and mouse-up would swallow the click, so redraws
// that nobody asked for (after a save, after a storage event) wait for the button to come up.
let pointerDown = false;
let pointerWaiters = [];
function pointerReleased() {
  pointerDown = false;
  const waiting = pointerWaiters;
  pointerWaiters = [];
  setTimeout(() => waiting.forEach((w) => w()), 0); // after the click event itself
}
document.addEventListener("pointerdown", () => { pointerDown = true; }, true);
document.addEventListener("pointerup", pointerReleased, true);
document.addEventListener("pointercancel", pointerReleased, true);
window.addEventListener("blur", pointerReleased);
const pointerIdle = () => (pointerDown
  ? Promise.race([new Promise((r) => pointerWaiters.push(r)), new Promise((r) => setTimeout(r, 1500))])
  : Promise.resolve());
// Reloads from storage unless a row is being edited (the edit reloads when it ends).
async function reloadWhenIdle() {
  await pointerIdle();
  if (editingKey === null) await load();
}

function renderBackup() {
  const on = meta.settings.backup;
  const status = on ? backupStatus() : "";
  $("backup-toggle").setAttribute("aria-checked", String(on));
  $("backup-toggle").replaceChildren(
    el("span", { class: "state", text: `Weekly backup: ${on ? "on" : "off"}` }),
    ...(status ? [sep(), status] : []),
  );
}

function showFlash(text, ms = 5000) {
  clearTimeout(flash?.timer);
  flash = { text, timer: setTimeout(() => { flash = null; render(); }, ms) };
  render();
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function setExportOpen(open) {
  $("export-menu").hidden = !open;
  $("export").setAttribute("aria-expanded", String(open));
}
const exportOpen = () => !$("export-menu").hidden;

async function doExport(kind) {
  setExportOpen(false);
  const all = await store.all();
  const base = `${PRODUCT_NAME.toLowerCase()}-export-${today()}`;
  if (kind === "csv") download(`${base}.csv`, toCsv(all), "text/csv;charset=utf-8");
  else download(`${base}.json`, toJson(all, Date.now()), "application/json");
}

async function doImport(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) { showFlash("That file is too large to import"); return; }
  const now = Date.now();
  let incoming;
  try {
    incoming = readImport(await file.text(), file.name, now);
  } catch (e) {
    console.error(e);
    showFlash("Couldn't read that file");
    return;
  }
  if (!incoming.records.length) { showFlash("No links found in that file"); return; }
  let out;
  try {
    out = await enqueue(() => importRecords(store, incoming, now));
  } catch (e) {
    console.error(e);
    showFlash("Couldn't save the import");
    return;
  }
  await load();
  showFlash(`Imported ${out.added} new · ${out.updated} updated${incoming.skipped ? ` · skipped ${incoming.skipped}` : ""}`);
}

async function toggleBackup() {
  const was = meta.settings.backup;
  meta = { ...meta, settings: { ...meta.settings, backup: !was } };
  renderBackup();
  try {
    await enqueue(() => store.setMeta({ settings: { backup: !was } }));
  } catch (e) {
    console.error(e);
    meta = { ...meta, settings: { ...meta.settings, backup: was } };
    showFlash("Couldn't save that change");
  }
}

// ---- Google sync: one line of text in the footer ----
// The worker does the syncing (sync/engine.js). This page asks it for the status, hears
// when the status changes, and sends the three things a person can ask for.
const SYNCING_AFTER_MS = 800;
let syncStatus = null; // the worker's last answer; null until the first one
let connecting = false; // Google's sign-in window is open
let awaitingJoin = false; // connected from here with sites already saved: say what the first sync did
let syncFocus = false; // the keyboard was on the line when its control went away
let syncShape = "";
let syncingTimer = null;
let syncHeard = 0; // how many times the worker has announced a change
// One sentence the line itself says for a few seconds, right where the control was
// pressed (the notice beside the tabs can be a long scroll away from the footer).
let syncSaid = null; // { text, timer }
function unsay() { clearTimeout(syncSaid?.timer); syncSaid = null; }
function say(text, ms = 6000) {
  unsay();
  syncSaid = { text, timer: setTimeout(() => { syncSaid = null; renderSync(); }, ms) };
  renderSync();
}
const ask = async (msg) => { try { return (await chrome.runtime.sendMessage(msg)) ?? null; } catch { return null; } };
const sites = (n) => `${n} ${n === 1 ? "site" : "sites"}`;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function ago(t) {
  const s = Math.max(0, Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return relative.format(-Math.floor(s / 60), "minute");
  if (s < DAY_MS / 1000) return relative.format(-Math.floor(s / 3600), "hour");
  return relative.format(-Math.floor(s / (DAY_MS / 1000)), "day");
}

// What the line says and offers: { text, when, act: [label, handler], open: url, off }.
//   tail: the words come after the control, so the control stays where it was pressed
function syncView() {
  const s = syncStatus;
  if (connecting) return { text: "Connecting…" };
  if (!s?.connected) return { act: ["Connect Google", syncConnect], ...(syncSaid ? { text: syncSaid.text, tail: true } : {}) };
  const rest = { open: s.sheetUrl, off: true };
  if (s.state === "needs-reconnect") return { act: ["Reconnect Google", syncConnect], ...rest };
  if (s.paused) return { text: `Sync paused · it would remove ${s.paused.removed} of ${sites(s.paused.total)}`, act: ["Go ahead", syncGoAhead], off: true };
  if (syncSaid) return { text: syncSaid.text, ...rest };
  if (s.state === "offline" || s.state === "error") return { text: "Not synced yet · will retry", ...rest };
  if (s.state === "syncing" || !s.lastSyncAt) return { text: "Syncing…", ...rest };
  return { text: "Synced with Google", when: s.lastSyncAt, ...rest };
}

function renderSync() {
  if (!syncStatus && !connecting) return;
  const v = syncView();
  const root = $("sync");
  root.hidden = false;
  root.classList.toggle("tail", !!v.tail);
  const lineLast = root.lastElementChild === $("sync-line");
  if (!!v.tail !== lineLast) root[v.tail ? "append" : "prepend"]($("sync-line"));
  $("sync-tailsep").hidden = !v.tail;
  $("sync-line").hidden = !v.text;
  // The words are a live region; the time beside them is not, so a minute passing is not read out.
  if ($("sync-status").textContent !== (v.text || "")) {
    $("sync-status").replaceChildren(...(v.text || "").split(" · ").flatMap((t, i) => (i ? [sep(), t] : [t])));
  }
  $("sync-when").hidden = !v.when;
  if (v.when) {
    const time = $("sync-when").querySelector("time");
    const text = ago(v.when);
    if (time.textContent !== text) time.textContent = text;
    time.dateTime = new Date(v.when).toISOString();
  }
  const links = $("sync-links");
  const shape = [v.text ? "text" : "", v.tail ? "tail" : "", v.act?.[0], v.open, v.off].join("|");
  if (shape === syncShape) return;
  // The controls are rebuilt only when they change, and the keyboard stays on the line.
  const had = links.contains(document.activeElement) ? document.activeElement.id : null;
  if (document.activeElement !== document.body && !had) syncFocus = false;
  syncShape = shape;
  const parts = [
    v.act && el("button", { type: "button", id: "sync-act", text: v.act[0], onclick: v.act[1] }),
    v.open && el("a", { id: "sync-open", href: v.open, target: "_blank", rel: "noopener", text: "Open sheet" }),
    v.off && el("button", { type: "button", id: "sync-off", text: "Disconnect", onclick: syncDisconnect }),
  ].filter(Boolean);
  links.replaceChildren(...parts.flatMap((p, i) => [i || (v.text && !v.tail) ? el("span", { class: i ? "sep" : "sep lead", text: " · " }) : null, p]).filter(Boolean));
  if (had || syncFocus) {
    // During the first sync the sheet's link is not there yet: wait for it.
    const first = syncStatus?.connected && syncStatus.state === "syncing" && !syncStatus.lastSyncAt;
    const next = (had && links.querySelector(`#${had}`)) || (first ? null : parts[0]);
    next?.focus({ preventScroll: true }); // the page stays where the reader has it
    syncFocus = !next;
  }
}

// A sync that is over in a moment changes nothing on screen: "Syncing…" is for one that takes a while.
function setSync(status) {
  if (!status) return;
  clearTimeout(syncingTimer);
  const shown = syncStatus;
  const settled = shown?.connected && shown.state !== "syncing" && shown.lastSyncAt;
  if (status.state === "syncing" && settled && !connecting) {
    syncingTimer = setTimeout(() => { syncStatus = status; renderSync(); }, SYNCING_AFTER_MS);
    return;
  }
  syncStatus = status;
  // news about the sync itself comes before a sentence about something already done
  if (status.connected && status.state !== "idle") unsay();
  renderSync();
  if (!status.connected) awaitingJoin = false;
  else if (awaitingJoin && status.state === "idle" && status.lastSyncAt) {
    awaitingJoin = false;
    const { received = 0, sent = 0 } = status.joined || {};
    const text = received && sent ? `Added ${sites(received)} from Google and sent ${sent} of yours.`
      : received ? `Added ${sites(received)} from Google.`
      : sent ? `Sent your ${sites(sent)} to Google.` : "";
    if (text) say(text, 10000);
  }
}

async function syncConnect() {
  if (connecting) return;
  connecting = true;
  awaitingJoin = records.length > 0;
  unsay();
  renderSync();
  const heard = syncHeard;
  let r = await ask({ type: "sync-connect" });
  // No answer (the worker was restarted while Google's window was open): ask how things stand.
  if (!r) { const now = await ask({ type: "sync-status" }); if (now?.connected) r = { ...now, ok: true }; }
  connecting = false;
  // The first sync may have started, or even finished, before this answer came back:
  // what the worker said last is the newer of the two.
  if (r?.ok) { if (syncHeard !== heard && syncStatus?.connected) renderSync(); else setSync(r); return; }
  awaitingJoin = false;
  if (r) syncStatus = r;
  say(r?.error === "cancelled" ? "Sign-in was cancelled" : r?.error === "offline" ? "Couldn't reach Google" : "Couldn't connect to Google");
}

async function syncDisconnect() {
  const r = await ask({ type: "sync-disconnect" });
  if (!r) { say("Couldn't disconnect"); return; }
  setSync(r);
  say("Disconnected. The sheet and your library were both kept.", 8000);
}

async function syncGoAhead() {
  setSync(await ask({ type: "sync-now", force: true }));
}

chrome.runtime.onMessage.addListener((msg) => { if (msg?.type === "sync-changed") { syncHeard++; setSync(msg.status); } });
setInterval(renderSync, 20000);

async function loadMeta() {
  try { meta = await store.getMeta(); } catch { /* keep defaults */ }
  try {
    const due = (await chrome.alarms.getAll())
      .filter((a) => a.name === BACKUP_ALARM || a.name === FIRST_BACKUP_ALARM)
      .map((a) => a.scheduledTime);
    nextBackupAt = due.length ? Math.min(...due) : null;
  } catch { nextBackupAt = null; }
  renderBackup();
}

function renderAiPrompt() {
  const node = $("ai-prompt");
  const show = !aiDismissed && (aiStatus === "downloadable" || aiStatus === "downloading");
  node.hidden = !show;
  if (!show) return;
  if (aiStatus === "downloading") {
    node.textContent = `Downloading… ${Math.round(aiProgress * 100)}%`;
    return;
  }
  node.replaceChildren(
    "Smarter sorting is available on this computer. ",
    el("button", { type: "button", id: "ai-on", text: "Turn on", onclick: turnOnAi }),
    sep(),
    el("button", { type: "button", id: "ai-dismiss", text: "Dismiss", onclick: dismissAi }),
  );
}

async function initAi() {
  try {
    aiDismissed = !!(await store.getMeta()).aiPromptDismissed;
    if (typeof LanguageModel === "undefined") return;
    const a = await LanguageModel.availability();
    aiStatus = a === "downloadable" || a === "downloading" ? a : "unavailable";
    if (aiStatus === "downloading") aiProgress = 0;
  } catch {
    aiStatus = "unavailable";
  }
  renderAiPrompt();
}

async function turnOnAi() {
  aiStatus = "downloading";
  aiProgress = 0;
  renderAiPrompt();
  try {
    const session = await LanguageModel.create({
      monitor(m) {
        m.addEventListener("downloadprogress", (e) => { aiProgress = e.loaded; renderAiPrompt(); });
      },
    });
    try { session.destroy(); } catch { /* ignore */ }
    aiStatus = "unavailable"; // ready: hide the prompt
  } catch {
    aiStatus = "downloadable";
  }
  renderAiPrompt();
}

async function dismissAi() {
  aiDismissed = true;
  renderAiPrompt();
  try { await store.setMeta({ aiPromptDismissed: true }); } catch { /* ignore */ }
}

function resetView() {
  state.page = 1;
  selection.clear();
  lastClicked = null;
  editingKey = null;
}
function setTab(t) {
  state.tab = t;
  resetView();
  render();
  // On a narrow screen the tab row scrolls sideways: keep the chosen tab in view.
  $("tabs").querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function turnPage(by, toTop) {
  state.page += by;
  selection.clear();
  lastClicked = null;
  render();
  if (toTop) window.scrollTo(0, 0);
}
// First click sorts, second reverses, third goes back to newest first.
function setSort(key) {
  const first = key === "visits" ? "desc" : "asc";
  if (state.sortKey !== key) { state.sortKey = key; state.sortDir = first; }
  else if (state.sortDir === first) state.sortDir = first === "asc" ? "desc" : "asc";
  else { state.sortKey = "savedAt"; state.sortDir = "desc"; }
  state.page = 1;
  lastClicked = null;
  render();
}

async function saveEdit(key, edit, { refocus = false } = {}) {
  editingKey = null;
  const shown = records.find((r) => r.key === key);
  const differs = (r) => edit.name !== r.name || (edit.category !== undefined && (edit.category !== r.category || edit.subcategory !== r.subcategory));
  const changed = !!shown && differs(shown);
  // Show the result at once; storage follows.
  if (changed) Object.assign(shown, applyEdit(shown, edit, Date.now()));
  swapRow(key);
  if (refocus) focusRow(key);
  if (changed) {
    try {
      // Re-read inside the queue: visits or AI re-files may have landed while editing.
      await enqueue(async () => {
        const cur = await store.get(key);
        if (cur && differs(cur)) await store.put(applyEdit(cur, edit, Date.now()));
      });
    } catch (e) { console.error(e); showFlash("Couldn't save that change"); }
  }
  await reloadWhenIdle();
}

const expireUndo = (u) => setTimeout(() => { if (undo === u) { undo = null; render(); } }, UNDO_MS);

async function deleteKeys(keys) {
  const wanted = new Set(keys);
  const gone = records.filter((r) => wanted.has(r.key));
  if (!gone.length) return;
  // A second delete inside the undo window adds to the first: one Undo brings both back.
  const pending = undo && !undo.restoring ? undo.records.filter((r) => !wanted.has(r.key)) : [];
  clearTimeout(undo?.timer);
  const u = { records: [...pending, ...gone], restoring: false, failed: false, timer: null };
  u.timer = expireUndo(u);
  undo = u;
  selection.remove(keys);
  try {
    // Each page leaves a tombstone, so the delete reaches the other devices too.
    await enqueue(() => deletePages(store, gone.map((r) => r.key), Date.now()));
  } catch (e) {
    // Nothing was removed, so there is nothing to undo for these rows.
    console.error(e);
    if (undo && !undo.restoring) {
      undo.records = undo.records.filter((r) => !wanted.has(r.key));
      if (!undo.records.length) { clearTimeout(undo.timer); undo = null; }
    }
    showFlash("Couldn't delete");
  }
  await load();
}

async function doUndo() {
  if (!undo || undo.restoring) return;
  const u = undo;
  clearTimeout(u.timer);
  u.restoring = true;
  u.failed = false;
  render();
  try {
    // One write for the whole batch, and only for keys that are still missing:
    // a page saved again since the delete is left alone.
    // The tombstones go with it, and the pages come back stamped later than the delete.
    await enqueue(() => restorePages(store, u.records, Date.now()));
    if (undo === u) undo = null;
  } catch (e) {
    // Nothing is lost: keep the deleted records and leave Undo on screen until it works.
    console.error(e);
    u.restoring = false;
    u.failed = true;
  }
  await load();
}

$("search").addEventListener("input", (e) => { state.search = e.target.value; resetView(); render(); });
$("search").addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !e.target.value) return;
  e.preventDefault();
  e.target.value = "";
  state.search = "";
  resetView();
  render();
});
$("tabs").addEventListener("scroll", markTabOverflow, { passive: true });
window.addEventListener("resize", markTabOverflow);
$("prev").addEventListener("click", () => turnPage(-1));
$("next").addEventListener("click", () => turnPage(1));
$("prev-bottom").addEventListener("click", () => turnPage(-1, true));
$("next-bottom").addEventListener("click", () => turnPage(1, true));
$("import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; doImport(f); });
$("export").addEventListener("click", () => setExportOpen(!exportOpen()));
document.addEventListener("click", (e) => {
  if (exportOpen() && !e.target.closest?.("#export-wrap")) setExportOpen(false);
});
// Where there is no hover (a phone), a tap on a row shows its actions; a second tap puts them away.
$("tbody").addEventListener("click", (e) => {
  const row = e.target.closest(".row.body");
  if (!row || e.target.closest("a, button, input, select")) return;
  for (const other of $("tbody").querySelectorAll(".row.open")) if (other !== row) other.classList.remove("open");
  row.classList.toggle("open");
});
$("export-csv").addEventListener("click", () => doExport("csv"));
$("export-json").addEventListener("click", () => doExport("json"));
$("backup-toggle").addEventListener("click", toggleBackup);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && exportOpen()) {
    e.preventDefault();
    setExportOpen(false);
    $("export").focus();
    return;
  }
  const t = e.target;
  const typing = t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(t.tagName));
  if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    $("search").focus();
  }
});
// A burst of storage events (bulk writes, visit counts) becomes one reload.
let reloadTimer = null;
// The rows are redrawn only when a page changed: a sync with nothing new writes its time
// and leaves the list exactly as it is.
let pagesChanged = false;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  pagesChanged ||= Object.keys(changes).some((k) => k.startsWith("page:"));
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    if (pagesChanged) { pagesChanged = false; reloadWhenIdle(); }
    loadMeta();
  }, 150);
});

$("product-name").textContent = PRODUCT_NAME;
document.title = PRODUCT_NAME;
async function showShortcut() {
  const keys = await shortcutLabel();
  // "Alt+Shift+S" becomes three keycaps; a Mac's "⌥⇧S" is one.
  const caps = keys.split("+").flatMap((k, i) => [i ? el("span", { class: "plus", text: "+" }) : null, el("kbd", { class: "kbd", text: k })]);
  $("shortcut-hint").replaceChildren("Press ", ...caps.filter(Boolean), " on any tab to save it");
}

initAi();
loadMeta();
Promise.all([load(), showShortcut(), ask({ type: "sync-status" }).then(setSync)]).then(() => { document.body.dataset.ready = ""; });
