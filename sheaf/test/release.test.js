import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles } from "../tools/release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the release leaves out the Google connection test page and every test helper", () => {
  const files = listFiles(root);
  assert.ok(files.includes("sync/engine.js") && files.includes("sync/google.js") && files.includes("sync/sheets.js"));
  assert.deepEqual(files.filter((f) => /(^|\/)test(\.|\/)/.test(f)), []);
});
