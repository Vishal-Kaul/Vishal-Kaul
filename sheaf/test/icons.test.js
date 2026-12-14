import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const SIZES = [16, 32, 48, 128];

// Decodes the 8-bit RGBA PNGs the generator writes (filter 0 on every row).
function pixels(file) {
  const buf = fs.readFileSync(path.join(root, file));
  const size = buf.readUInt32BE(16);
  assert.equal(buf.readUInt32BE(20), size, `${file} is square`);
  const idat = [];
  for (let p = 8; p < buf.length;) {
    const len = buf.readUInt32BE(p);
    if (buf.toString("latin1", p + 4, p + 8) === "IDAT") idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const at = (x, y) => [...raw.subarray(y * (size * 4 + 1) + 1 + x * 4, y * (size * 4 + 1) + 5 + x * 4)];
  return { size, at };
}
const near = (c, [r, g, b], slack = 6) => Math.abs(c[0] - r) <= slack && Math.abs(c[1] - g) <= slack && Math.abs(c[2] - b) <= slack && c[3] === 255;
const INK = [0x1c, 0x1b, 0x18], ACCENT = [0xc9, 0x3a, 0x22], GREEN = [0x1f, 0x7a, 0x55], SHEET = [0xfb, 0xfa, 0xf6];

test("every icon the manifest and the worker name exists at its stated size", () => {
  for (const kind of ["idle", "saved", "done", "brand"]) {
    for (const s of SIZES) assert.equal(pixels(`assets/icons/${kind}-${s}.png`).size, s);
  }
  for (const s of SIZES) {
    assert.equal(manifest.icons[s], `assets/icons/brand-${s}.png`);
    assert.equal(manifest.action.default_icon[s], `assets/icons/idle-${s}.png`);
  }
});

test("the 16 px mark sits on whole pixels: solid ink lines, no half-tone edges", () => {
  const { at } = pixels("assets/icons/saved-16.png");
  for (const i of [5, 6, 9, 10]) {
    assert.ok(near(at(i, 1), INK, 0), `top frame at ${i}`);
    assert.ok(near(at(1, i), INK, 0), `left frame at ${i}`);
    assert.ok(near(at(i, 7), INK, 0) && near(at(i, 8), INK, 0), `cross at ${i}`);
  }
  assert.ok(near(at(4, 4), ACCENT, 0), "saved cell is vermilion");
  assert.ok(near(at(11, 4), SHEET, 0), "other cells are sheet");
  assert.ok(near(pixels("assets/icons/idle-16.png").at(4, 4), SHEET, 0), "idle has no vermilion");
  // the keyline: a faint light rim outside the frame
  const rim = at(8, 0);
  assert.ok(rim[3] > 40 && rim[3] < 200 && rim[0] > 240, "light, translucent keyline");
});

test("the store icon carries the vermilion cell and has padding", () => {
  const { at } = pixels("assets/icons/brand-128.png");
  assert.equal(at(2, 64)[3], 0, "padding is transparent");
  assert.ok(near(at(44, 44), ACCENT), "vermilion cell");
});

test("the done badge is whole: inside the canvas, ringed in sheet", () => {
  for (const s of SIZES) {
    const { at } = pixels(`assets/icons/done-${s}.png`);
    const outer = s === 16 ? 4.5 : Math.round((s * 10) / 16) / 2, c = s - outer;
    // green all the way round, a little inside the disc's edge
    const ring = Math.max(1, Math.round(s / 16)), r = outer - ring - 1;
    for (const [dx, dy] of [[1, 0], [0, 1], [-0.7, -0.7], [0, -1]]) {
      const p = at(Math.floor(c + dx * r), Math.floor(c + dy * r));
      assert.ok(near(p, GREEN, 40), `badge edge intact at ${s}px (${dx},${dy}): ${p}`);
    }
    // the last row and column still hold part of the ring, not a cut-off disc
    assert.ok(!near(at(s - 1, Math.floor(c)), GREEN, 40), `ring on the right edge at ${s}px`);
    assert.ok(!near(at(Math.floor(c), s - 1), GREEN, 40), `ring on the bottom edge at ${s}px`);
  }
});

test("at 16 px the done badge is a plain green dot with a ring that curves inside the canvas", () => {
  const { at } = pixels("assets/icons/done-16.png");
  // solid green, no tick
  for (let y = 9; y <= 13; y++) for (let x = 9; x <= 13; x++) assert.ok(near(at(x, y), GREEN, 0), `dot at ${x},${y}: ${at(x, y)}`);
  // the corner pixel is clear and the ring thins towards the edge instead of running along it
  assert.ok(at(15, 15)[3] < 40, "corner is clear");
  assert.ok(at(15, 8)[3] < 255 && at(8, 15)[3] < 255, "ring curves away before the corner");
});
