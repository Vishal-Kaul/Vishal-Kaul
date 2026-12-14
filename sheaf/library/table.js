import { MAIN, SUBS, label, isValid } from "../lib/categories.js";
import { displayLink } from "../lib/url-key.js";

export function el(tag, props = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) n.append(c);
  return n;
}

export function checkbox(state, onClick, ariaLabel, disabled = false) {
  return el("button", {
    type: "button", class: "cb", role: "checkbox", "aria-checked": state, "aria-label": ariaLabel, onclick: onClick, disabled,
  });
}

const COLUMNS = [
  ["name", "Site", "c-name"],
  ["link", "Link", "c-link"],
  ["category", "Category", "c-cat"],
  ["visits", "Visits", "c-visits"],
];

export function renderHead(root, { sortKey, sortDir, selection, pageKeys, total, handlers }) {
  root.replaceChildren();
  const state = selection.headerState(pageKeys);
  const cbState = state === "none" ? "false" : state === "some" ? "mixed" : "true";
  root.append(el("div", { class: "c-check" }, checkbox(cbState, handlers.headerCheck, "Select page", pageKeys.length === 0)));
  if (selection.size > 0) {
    const bulk = el("div", { class: "bulk" }, [
      el("span", { text: `${selection.size} selected` }),
      el("button", { type: "button", class: "del", text: "Delete", onclick: handlers.bulkDelete }),
      el("button", { type: "button", class: "cancel", text: "Cancel", onclick: handlers.cancel }),
    ]);
    if (state === "page" && total > pageKeys.length) {
      bulk.append(el("button", { type: "button", class: "all", text: `Select all ${total}`, onclick: handlers.selectAll }));
    }
    root.append(bulk);
    return;
  }
  for (const [key, text, cls] of COLUMNS) {
    const sorted = sortKey === key;
    const ariaSort = !sorted ? "none" : sortDir === "asc" ? "ascending" : "descending";
    root.append(el("div", { class: cls, role: "columnheader", "aria-sort": ariaSort },
      // The whole column sorts on a click; the focus ring is drawn round the label alone.
      el("button", { type: "button", class: "hcell" + (sorted ? " sorted" : ""), onclick: () => handlers.sort(key) },
        el("span", { text: text + (sorted ? (sortDir === "asc" ? " ↑" : " ↓") : "") }))));
  }
}

const longDate = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export function renderRow(rec, { selected, editing, handlers }) {
  const row = el("div", {
    class: "row body" + (selected ? " selected" : "") + (editing ? " editing" : ""),
    role: "row", "data-key": rec.key, title: `Saved ${longDate(rec.savedAt)}`,
  });
  row.append(el("div", { class: "c-check" },
    checkbox(selected ? "true" : "false", (e) => handlers.toggle(rec.key, e.shiftKey), `Select ${rec.name}`)));

  // dir="auto": an Arabic or Hebrew name reads right-to-left without turning the row round.
  const nameCell = el("div", { class: "c-name", role: "cell", dir: "auto" });
  const catCell = el("div", { class: "c-cat", role: "cell" });
  if (editing) {
    const input = el("input", { class: "edit-name", type: "text", value: rec.name, "aria-label": "Name", dir: "auto" });
    input.value = rec.name;
    const select = el("select", { class: "edit-cat", "aria-label": "Category" });
    for (const main of MAIN) {
      const g = el("optgroup", { label: main });
      for (const sub of SUBS[main]) g.append(el("option", { value: `${main}|${sub}`, text: label(main, sub) }));
      select.append(g);
    }
    const cur = `${rec.category}|${rec.subcategory}`;
    select.value = isValid(rec.category, rec.subcategory) ? cur : `${MAIN[0]}|${SUBS[MAIN[0]][0]}`;
    // Behaves like a spreadsheet cell: Enter, leaving the row or picking a category
    // saves; Esc cancels. `done` makes sure exactly one of them wins.
    const initialCat = select.value;
    let done = false;
    let arrowing = false; // the list is being walked with the keyboard: wait for Enter or blur
    const finish = (how, opts) => {
      if (done) return;
      done = true;
      if (how === "cancel") { handlers.cancelEdit(rec.key); return; }
      const [category, subcategory] = select.value.split("|");
      const cat = select.value === initialCat ? {} : { category, subcategory };
      handlers.saveEdit(rec.key, { name: input.value.trim() || rec.name, ...cat }, opts);
    };
    const onKey = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finish("save", { refocus: true });
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish("cancel");
      }
    };
    input.addEventListener("keydown", onKey);
    select.addEventListener("keydown", (e) => { arrowing = true; onKey(e); });
    select.addEventListener("pointerdown", () => { arrowing = false; });
    select.addEventListener("change", () => { if (!arrowing) finish("save"); });
    row.addEventListener("focusout", (e) => {
      if (e.relatedTarget === input || e.relatedTarget === select) return;
      // Chrome also fires this while a redraw is removing the row: let that finish first.
      // Focus moving to this row's own checkbox stays on the row once it is redrawn.
      const within = row.contains(e.relatedTarget);
      queueMicrotask(() => finish("save", { refocus: within }));
    });
    nameCell.append(input);
    catCell.append(select);
  } else {
    nameCell.textContent = rec.name;
    nameCell.title = rec.name;
    // Real text, so it reads and copies as "Portfolio · Designer"; the dot is only styled.
    catCell.append(rec.category, el("span", { class: "sep", text: " · " }), rec.subcategory);
  }
  // While the row is edited, Tab goes from the name straight to the category list.
  const link = el("a", {
    href: rec.url, target: "_blank", rel: "noopener", text: displayLink(rec.url), title: rec.url, tabindex: editing ? "-1" : null,
  });
  row.append(
    nameCell,
    el("div", { class: "c-link", role: "cell" }, link),
    catCell,
    el("div", { class: "c-visits", role: "cell", text: String(rec.visits) }),
  );
  row.append(el("div", { class: "pill" }, [
    // The Link cell is already the row's keyboard stop for opening the page.
    el("a", { class: "open", href: rec.url, target: "_blank", rel: "noopener", text: "Open ↗", tabindex: "-1" }),
    el("button", { type: "button", class: "copy", text: "Copy link", onclick: (e) => handlers.copy(rec, e.currentTarget) }),
    el("button", { type: "button", class: "edit", text: "Edit", onclick: () => handlers.edit(rec.key) }),
    el("span", { class: "sep" }),
    el("button", { type: "button", class: "delete", text: "Delete", onclick: () => handlers.remove(rec.key) }),
  ]));
  return row;
}
