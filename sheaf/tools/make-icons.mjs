// Generates assets/icons/{idle,saved,done,brand}-{16,32,48,128}.png with no dependencies.
// The mark is the Figma "Logo/Mark": a rounded frame with a 2x2 grid; saved fills the top-left cell.
//   idle   the empty mark (toolbar default)
//   saved  the mark with the vermilion cell (this page is in the library)
//   done   saved plus a green tick badge (just saved)
//   brand  the vermilion mark with padding, for the manifest "icons" (extensions page, store)
// Every straight edge lands on a whole pixel at every size, so the 16 px icon is crisp.
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../assets/icons");
const INK = [0x1c, 0x1b, 0x18], SHEET = [0xfb, 0xfa, 0xf6], ACCENT = [0xc9, 0x3a, 0x22], GREEN = [0x1f, 0x7a, 0x55], WHITE = [255, 255, 255];
const KEYLINE_ALPHA = 0.35; // a faint sheet-coloured rim: invisible on a light toolbar, an edge on a dark one
const SIZES = [16, 32, 48, 128];
const BRAND_PADDING = { 16: 0, 32: 2, 48: 4, 128: 16 };

function inRoundRect(x, y, x0, y0, w, h, r) {
  x -= x0; y -= y0;
  if (x < 0 || y < 0 || x > w || y > h) return false;
  const cx = x < r ? r : x > w - r ? w - r : x, cy = y < r ? r : y > h - r ? h - r : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
// Whole-pixel measurements for a mark `m` pixels across: keyline, frame stroke, cross stroke, cell.
export function geometry(m) {
  const key = Math.max(1, Math.round(m / 24));
  const frame = Math.max(1, Math.round(((m - 2 * key) * 1.5) / 22));
  let cross = frame;
  if ((m - 2 * key - 2 * frame - cross) % 2) cross++; // both cells the same whole width
  const cell = (m - 2 * key - 2 * frame - cross) / 2;
  return { key, frame, cross, cell };
}
// [r, g, b, alpha] at a point of a canvas `size` pixels across, or null for transparent.
function sample(x, y, size, kind) {
  const pad = kind === "brand" ? BRAND_PADDING[size] : 0;
  const m = size - 2 * pad;
  const { key, frame, cross, cell } = geometry(m);
  const u = x - pad, v = y - pad; // mark space
  const body = m - 2 * key, radius = (body * 5) / 22;
  let c = null;
  if (inRoundRect(u, v, 0, 0, m, m, radius + key)) c = [...SHEET, KEYLINE_ALPHA];
  if (inRoundRect(u, v, key, key, body, body, radius)) {
    c = [...INK, 1];
    const inner = key + frame, span = body - 2 * frame;
    if (inRoundRect(u, v, inner, inner, span, span, Math.max(0, radius - frame))) {
      const mid = inner + cell;
      const onCross = (u >= mid && u <= mid + cross) || (v >= mid && v <= mid + cross);
      const filled = kind !== "idle" && u < mid && v < mid;
      c = [...(onCross ? INK : filled ? ACCENT : SHEET), 1];
    }
  }
  if (kind === "done") {
    // The badge sits wholly inside the canvas, with a sheet-coloured ring to part it from the mark.
    // At 16 px a tick would be a smudge: the badge is a plain green dot, a little smaller,
    // so its ring has room to curve inside the last row and column.
    const small = size < 32;
    const outer = small ? 4.5 : Math.round((size * 10) / 16) / 2, ring = Math.max(1, Math.round(size / 16)), disc = outer - ring;
    const cx = size - outer, cy = size - outer, d = Math.hypot(x - cx, y - cy);
    if (d <= outer) c = [...SHEET, 1];
    if (d <= disc) c = [...GREEN, 1];
    const p = (dx, dy) => [cx + dx * disc, cy + dy * disc];
    const [a, b, e] = [p(-0.5, 0.04), p(-0.14, 0.4), p(0.5, -0.36)];
    const tick = Math.min(distSeg(x, y, ...a, ...b), distSeg(x, y, ...b, ...e));
    if (!small && tick <= Math.max(0.6, disc * 0.15)) c = [...WHITE, 1];
  }
  return c;
}
function render(size, kind) {
  const SS = 8, px = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const c = sample(i + (sx + 0.5) / SS, j + (sy + 0.5) / SS, size, kind);
      if (c) { r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3]; }
    }
    const o = (j * size + i) * 4;
    if (a) { px[o] = Math.round(r / a); px[o + 1] = Math.round(g / a); px[o + 2] = Math.round(b / a); px[o + 3] = Math.round((a / (SS * SS)) * 255); }
  }
  return px;
}
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type), len = Buffer.alloc(4), sum = Buffer.alloc(4);
  len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, sum]);
}
function png(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
fs.mkdirSync(OUT, { recursive: true });
for (const kind of ["idle", "saved", "done", "brand"]) for (const size of SIZES) fs.writeFileSync(path.join(OUT, `${kind}-${size}.png`), png(size, render(size, kind)));
