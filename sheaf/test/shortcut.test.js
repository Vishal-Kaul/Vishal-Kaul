import test from "node:test";
import assert from "node:assert/strict";
import { formatShortcut, isMac, getShortcut, SHORTCUTS_URL } from "../shared/shortcut.js";

test("formatShortcut leaves the keys as Chrome reports them off the Mac", () => {
  assert.equal(formatShortcut("Alt+Shift+S", false), "Alt+Shift+S");
  assert.equal(formatShortcut("Ctrl+Shift+Y", false), "Ctrl+Shift+Y");
});

test("formatShortcut renders Mac symbols in the usual order", () => {
  assert.equal(formatShortcut("Alt+Shift+S", true), "⌥⇧S");
  assert.equal(formatShortcut("Shift+Alt+S", true), "⌥⇧S");
  assert.equal(formatShortcut("Command+Shift+Y", true), "⇧⌘Y");
  assert.equal(formatShortcut("MacCtrl+Alt+K", true), "⌃⌥K");
  assert.equal(formatShortcut("⌥⇧S", true), "⌥⇧S");
});

test("formatShortcut returns null when no key is assigned", () => {
  for (const v of ["", "   ", null, undefined]) {
    assert.equal(formatShortcut(v, false), null);
    assert.equal(formatShortcut(v, true), null);
  }
});

test("isMac reads userAgentData first, then platform", () => {
  assert.equal(isMac({ userAgentData: { platform: "macOS" }, platform: "Linux x86_64" }), true);
  assert.equal(isMac({ userAgentData: { platform: "Windows" }, platform: "MacIntel" }), false);
  assert.equal(isMac({ platform: "MacIntel" }), true);
  assert.equal(isMac({ platform: "Win32" }), false);
  assert.equal(isMac(undefined), false);
});

test("getShortcut reads the save-and-close command and never throws", async () => {
  const cmds = (list) => ({ getAll: async () => list });
  const win = { platform: "Win32" };
  assert.equal(await getShortcut(cmds([{ name: "_execute_action", shortcut: "Ctrl+B" }, { name: "save-and-close", shortcut: "Alt+Shift+S" }]), win), "Alt+Shift+S");
  assert.equal(await getShortcut(cmds([{ name: "save-and-close", shortcut: "Alt+Shift+S" }]), { platform: "MacIntel" }), "⌥⇧S");
  assert.equal(await getShortcut(cmds([{ name: "save-and-close", shortcut: "" }]), win), null);
  assert.equal(await getShortcut(cmds([]), win), null);
  assert.equal(await getShortcut({ getAll: async () => { throw new Error("no"); } }, win), null);
  assert.equal(await getShortcut(undefined, win), null);
});

test("the settings address is Chrome's shortcut page", () => {
  assert.equal(SHORTCUTS_URL, "chrome://extensions/shortcuts");
});

test("needsShortcutSetup: only a fresh install with no key assigned", async () => {
  const { needsShortcutSetup } = await import("../shared/shortcut.js");
  const none = { getAll: async () => [{ name: "save-and-close", shortcut: "" }] };
  const set = { getAll: async () => [{ name: "save-and-close", shortcut: "Alt+Shift+S" }] };
  assert.equal(await needsShortcutSetup({ reason: "install" }, none), true);
  assert.equal(await needsShortcutSetup({ reason: "install" }, set), false);
  assert.equal(await needsShortcutSetup({ reason: "update" }, none), false);
  assert.equal(await needsShortcutSetup({ reason: "chrome_update" }, none), false);
});
