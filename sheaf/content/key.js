// Runs on every web page. Chrome assigns the save shortcut only at install and
// skips it on a conflict, and an extension cannot assign it itself, so the keys are
// also heard here. The worker saves from this only while Chrome's own shortcut is
// unassigned; with it assigned, Chrome takes the keys before the page sees them.
(() => {
  if (globalThis.__sheafKey) return;
  globalThis.__sheafKey = true;
  let fallback = true;
  const send = (msg) => {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined); // extension reloaded under this page
    }
  };
  send({ type: "page-shortcut-active" }).then((r) => { if (r && r.active === false) fallback = false; });
  addEventListener("keydown", (e) => {
    // e.code, not e.key: on a Mac, Option+Shift+S types "Í".
    if (e.code !== "KeyS" || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.repeat) return;
    if (!fallback) return;
    e.preventDefault();
    e.stopPropagation();
    send({ type: "page-shortcut" });
  }, true);
})();
