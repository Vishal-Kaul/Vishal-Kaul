import { PRODUCT_NAME } from "../lib/config.js";
import { displayLink, isSaveable } from "../lib/url-key.js";
import { shortcutKeys } from "../shared/shortcut.js";

const $ = (id) => document.getElementById(id);
const tabParam = new URLSearchParams(location.search).get("tab");
const tabId = tabParam ? Number(tabParam) : undefined;

const domainOf = (url) => displayLink(url).split(/[/?]/)[0];
const node = (tag, props = {}, text = "") => Object.assign(document.createElement(tag), props, { textContent: text });
const sep = () => node("span", { className: "sep" }, " · ");
const ask = async (msg) => { try { return (await chrome.runtime.sendMessage(msg)) ?? null; } catch { return null; } };
const openLibrary = (e) => {
  e.preventDefault();
  chrome.runtime.sendMessage({ type: "open-library" });
  window.close();
};

// "Blog · Design" with the category's own dot, the way the library's tabs mark it.
function showFiled(lead, category, subcategory) {
  if (!category) return;
  $("filed-dot").style.background = `var(--cat-${category.toLowerCase()}-dot)`;
  $("filed-dot").hidden = false;
  $("filed-text").replaceChildren(`${lead} ${category}`, ...(subcategory ? [sep(), subcategory] : []));
  $("filed").hidden = false;
}

async function showKeys() {
  const caps = (await shortcutKeys()).flatMap((k, i) => [i ? node("span", { className: "plus" }, "+") : null, node("kbd", { className: "kbd" }, k)]);
  $("keys").replaceChildren(node("span", { className: "lead" }, "or press"), ...caps.filter(Boolean));
  $("keys").hidden = false;
}

// ---- Google: one line at the foot. The worker owns the sign-in, because this window
// closes as soon as Google's opens; how it went is shown when a page is next open.
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function ago(t) {
  const s = Math.max(0, Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return relative.format(-Math.floor(s / 60), "minute");
  if (s < 86400) return relative.format(-Math.floor(s / 3600), "hour");
  return relative.format(-Math.floor(s / 86400), "day");
}
const FAILED = { cancelled: "Sign-in was cancelled", offline: "Couldn't reach Google" };
let asked = false; // Connect Google was pressed here
let refocus = false; // the keyboard was on the control when it went away

//   text, dot (ok | wait | busy | alert), when, connect: offer the button, library: words of a link to the library
function googleView(s) {
  if (asked && !s?.connected && !s?.connectFailed) return { dot: "busy", text: "Connecting to Google…" };
  if (!s) return {};
  if (s.connecting) return { dot: "busy", text: "Connecting to Google…" };
  if (!s.connected) return { text: s.connectFailed ? FAILED[s.connectFailed.error] || "Couldn't connect" : "Saved on this computer", connect: true };
  if (s.state === "needs-reconnect") return { dot: "alert", text: "Google sign-in needed", library: "Fix in library ↗" };
  if (s.paused) return { dot: "alert", text: "Sync paused", library: "Review in library ↗" };
  if (s.state === "offline" || s.state === "error") return { dot: "wait", text: "Not synced yet · will retry" };
  if (s.state === "syncing" || !s.lastSyncAt) return { dot: "busy", text: "Syncing…" };
  return { dot: "ok", text: "Synced with Google", when: s.lastSyncAt };
}

function renderGoogle(s) {
  const v = googleView(s);
  $("google-line").hidden = !v.text;
  $("google-dot").hidden = !v.dot;
  $("google-dot").className = v.dot || "";
  if ($("google-text").textContent !== (v.text || "")) {
    $("google-text").replaceChildren(...(v.text || "").split(" · ").flatMap((t, i) => (i ? [sep(), t] : [t])));
  }
  $("google-when").hidden = !v.when;
  if (v.when) $("google-when").querySelector("time").textContent = ago(v.when);
  const want = v.connect ? "connect" : v.library || "";
  // A failed sign-in shown here has been seen: no page opened later says it again.
  if (s?.connectFailed && !s.connected && !asked && seenFailed !== s.connectFailed.at) {
    seenFailed = s.connectFailed.at;
    ask({ type: "sync-connect-seen" });
  }
  const box = $("google-do");
  if (box.dataset.shape === want) return;
  // The keyboard stays on the line: on the control that takes the place of the one pressed.
  refocus ||= box.contains(document.activeElement);
  box.dataset.shape = want;
  if (v.connect) box.replaceChildren(node("button", { type: "button", id: "google-connect", onclick: connect }, "Connect Google"));
  else if (v.library) box.replaceChildren(node("a", { id: "google-library", href: "#", onclick: openLibrary }, v.library));
  else box.replaceChildren();
  if (refocus && box.firstElementChild) { box.firstElementChild.focus(); refocus = false; }
}
let seenFailed = 0;

function connect() {
  asked = true;
  renderGoogle(null);
  // Not waited for: Google's window takes the focus and this one closes. If it stays
  // open (the sign-in needed no window), the answer is shown here. No answer at all
  // (the worker was restarted): ask how things stand, and offer the button again.
  ask({ type: "sync-connect" }).then(async (r) => {
    r ??= await ask({ type: "sync-status" });
    asked = false;
    renderGoogle(r ?? { connected: false });
  });
}

async function init() {
  document.title = PRODUCT_NAME;
  $("product-name").textContent = PRODUCT_NAME;
  $("library").addEventListener("click", openLibrary);
  const [state, google] = await Promise.all([ask({ type: "state-for-active", tabId }), ask({ type: "sync-status" })]);
  const s = state || { saved: false, title: "", url: "" };
  let filing = null;
  $("title").textContent = s.title || s.url || "";
  const primary = $("primary");
  if (!isSaveable(s.url)) {
    $("meta").textContent = "This page can’t be saved";
    $("meta").classList.add("plain");
    $("save").remove();
  } else if (s.saved) {
    const n = s.record.visits;
    $("meta").textContent = `${domainOf(s.url)} · Saved · ${n} ${n === 1 ? "visit" : "visits"}`;
    showFiled("Filed under", s.record.category, s.record.subcategory);
    primary.textContent = "Close tab";
    $("save").hidden = false;
  } else {
    $("meta").textContent = domainOf(s.url);
    // The category comes from the page itself and may take a moment: its line is kept
    // free, so nothing moves when it arrives.
    $("filed-dot").hidden = true;
    $("filed").hidden = false;
    filing = ask({ type: "filing-for-active", tabId, url: s.url }).then((f) => showFiled("Will be filed under", f?.category, f?.subcategory));
    primary.textContent = "Save and close";
    await showKeys();
    $("save").hidden = false;
  }
  primary.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "save-active" });
    window.close();
  });
  renderGoogle(google);
  chrome.runtime.onMessage.addListener((msg) => { if (msg?.type === "sync-changed") renderGoogle(msg.status); });
  document.body.dataset.painted = "";
  await filing;
  document.body.dataset.ready = "";
}
init();
