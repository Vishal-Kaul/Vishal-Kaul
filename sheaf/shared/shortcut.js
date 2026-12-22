// The save shortcut as the user really has it, for the popup and the library.
// Chrome may leave the suggested key unassigned (another extension or the system
// owns it), and the user can change it, so the keys are always read, never assumed.

export const SAVE_COMMAND = "save-and-close";
export const SHORTCUTS_URL = "chrome://extensions/shortcuts";

const MAC_SYMBOL = { macctrl: "⌃", ctrl: "⌃", control: "⌃", alt: "⌥", option: "⌥", shift: "⇧", command: "⌘", cmd: "⌘" };
const MAC_ORDER = "⌃⌥⇧⌘";

export function isMac(nav = globalThis.navigator) {
  const platform = nav?.userAgentData?.platform || nav?.platform || "";
  return /mac/i.test(platform);
}

// "Alt+Shift+S" stays as it is; on a Mac it reads "⌥⇧S". Nothing assigned gives null.
export function formatShortcut(shortcut, mac = isMac()) {
  const text = typeof shortcut === "string" ? shortcut.trim() : "";
  if (!text) return null;
  if (!mac || !text.includes("+")) return text;
  const mods = [];
  const keys = [];
  for (const part of text.split("+").map((p) => p.trim()).filter(Boolean)) {
    const symbol = MAC_SYMBOL[part.toLowerCase()];
    if (symbol) mods.push(symbol);
    else keys.push(part);
  }
  mods.sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
  return mods.join("") + keys.join("");
}

// Resolves to the keys as text, or null when the command has no key. Never rejects.
export async function getShortcut(commands = globalThis.chrome?.commands, nav = globalThis.navigator) {
  try {
    const all = await commands.getAll();
    return formatShortcut(all.find((c) => c.name === SAVE_COMMAND)?.shortcut, isMac(nav));
  } catch {
    return null;
  }
}

// Chrome's own page for assigning extension shortcuts (a plain link cannot open it).
export function openShortcutSettings() {
  return chrome.tabs.create({ url: SHORTCUTS_URL });
}

// The keys the pages themselves listen for (content/key.js) while Chrome has left
// the command unassigned.
export const FALLBACK_SHORTCUT = "Alt+Shift+S";

// The built-in keys as keycaps. The first key is "Option" on a Mac keyboard and "Alt"
// on every other, so it carries both names and the same words suit everybody.
export const DEFAULT_KEYS = ["Option / Alt", "Shift", "S"];

// What to show the user, one entry per keycap. The built-in keys (assigned or not)
// read the same on every computer; keys the user chose in Chrome are shown as Chrome
// reports them ("Ctrl+Shift+Y" as three caps, a Mac's "⇧⌘Y" as one). Never empty.
export async function shortcutKeys(commands = globalThis.chrome?.commands, nav = globalThis.navigator) {
  const mac = isMac(nav);
  const label = await getShortcut(commands, nav);
  if (label === null || label === formatShortcut(FALLBACK_SHORTCUT, mac)) return [...DEFAULT_KEYS];
  return label.split("+").map((k) => k.trim()).filter(Boolean);
}
