import { PRODUCT_NAME } from "../lib/config.js";
import { displayLink, isSaveable } from "../lib/url-key.js";
import { getShortcut, openShortcutSettings } from "../shared/shortcut.js";

const $ = (id) => document.getElementById(id);
const tabParam = new URLSearchParams(location.search).get("tab");
const tabId = tabParam ? Number(tabParam) : undefined;

const domainOf = (url) => displayLink(url).split(/[/?]/)[0];

async function init() {
  document.title = PRODUCT_NAME;
  $("product-name").textContent = PRODUCT_NAME;
  const s = (await chrome.runtime.sendMessage({ type: "state-for-active", tabId }).catch(() => null)) || { saved: false, title: "", url: "" };
  $("title").textContent = s.title || s.url || "";
  const primary = $("primary");
  if (!isSaveable(s.url)) {
    $("meta").textContent = "This page can’t be saved";
    $("meta").classList.add("plain");
    primary.remove();
  } else if (s.saved) {
    const n = s.record.visits;
    $("meta").textContent = `${domainOf(s.url)} · Saved · ${n} ${n === 1 ? "visit" : "visits"}`;
    $("primary-label").textContent = "Close tab";
    $("hint").remove();
    primary.hidden = false;
  } else {
    $("meta").textContent = domainOf(s.url);
    $("primary-label").textContent = "Save & close tab";
    const keys = await getShortcut();
    if (keys) {
      $("hint").textContent = keys;
      $("hint").hidden = false;
    } else {
      // No key is assigned: do not advertise one, offer the way to set it.
      $("hint").remove();
      $("set-shortcut").hidden = false;
    }
    primary.hidden = false;
  }
  primary.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "save-active" });
    window.close();
  });
  $("library").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.runtime.sendMessage({ type: "open-library" });
    window.close();
  });
  $("set-shortcut").addEventListener("click", async (e) => {
    e.preventDefault();
    await openShortcutSettings();
    window.close();
  });
  document.body.dataset.ready = "";
}
init();
