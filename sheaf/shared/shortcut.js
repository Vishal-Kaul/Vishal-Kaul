// The save shortcut as the user really has it, for the popup and the library.
// Chrome may leave the suggested key unassigned (another extension or the system
// owns it), and the user can change it, so the label is always read, never assumed.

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

// Chrome gives an extension no way to assign its own shortcut: it only honours the
// suggested key at first install, and skips it when another extension or the system
// holds that key. True when a fresh install was left without one.
export async function needsShortcutSetup(details, commands = globalThis.chrome?.commands) {
  if (details?.reason !== "install") return false;
  return (await getShortcut(commands, {})) === null;
}
