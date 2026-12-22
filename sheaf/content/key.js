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

  // A short note after a save. It shows on the tab left in front once the saved
  // tab has closed, in a closed shadow root so the page's styles cannot touch it.
  const showToast = (title, detail) => {
    if (window.top !== window || !document.documentElement) return;
    document.getElementById("sheaf-toast")?.remove();
    const host = document.createElement("div");
    host.id = "sheaf-toast";
    host.style.cssText = "all:initial;position:fixed;left:0;right:0;bottom:24px;z-index:2147483647;display:flex;justify-content:center;pointer-events:none";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .t{display:flex;align-items:center;gap:10px;max-width:min(440px,calc(100vw - 32px));box-sizing:border-box;
        padding:10px 16px 10px 12px;border-radius:10px;background:#1C1B18;color:#FBFAF6;
        font:500 13px/18px ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:0;
        box-shadow:0 1px 2px rgba(28,27,24,.2),0 8px 24px rgba(28,27,24,.22);
        opacity:0;transform:translateY(8px);transition:opacity .18s ease-out,transform .18s ease-out}
      .t.in{opacity:1;transform:none}
      .m{flex:none;width:18px;height:18px;border-radius:50%;background:#C93A22;display:grid;place-items:center}
      .b{min-width:0}
      .d{color:#BDB7AA;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      @media (prefers-reduced-motion:reduce){.t{transition:none;transform:none}}`;
    const box = document.createElement("div");
    box.className = "t";
    box.setAttribute("role", "status");
    const mark = document.createElement("span");
    mark.className = "m";
    mark.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M2 5.2 4.2 7.4 8 3" stroke="#FBFAF6" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const body = document.createElement("div");
    body.className = "b";
    const head = document.createElement("div");
    head.textContent = title;
    body.append(head);
    if (detail) {
      const sub = document.createElement("div");
      sub.className = "d";
      sub.textContent = detail;
      body.append(sub);
    }
    box.append(mark, body);
    root.append(style, box);
    document.documentElement.append(host);
    requestAnimationFrame(() => requestAnimationFrame(() => box.classList.add("in")));
    setTimeout(() => box.classList.remove("in"), 2800);
    setTimeout(() => host.remove(), 3100);
  };
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "sheaf-toast" && typeof msg.title === "string") showToast(msg.title, typeof msg.detail === "string" ? msg.detail : "");
    });
  } catch {
    // extension reloaded under this page
  }
})();
