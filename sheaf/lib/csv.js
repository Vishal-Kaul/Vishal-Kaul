import { isSaveable } from "./url-key.js";
import { SCHEMA_VERSION } from "./config.js";

export const CSV_HEADER = "name,url,category,subcategory,visits,saved_at,category_source,last_visited_at,updated_at";

function cell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const iso = (t) => (Number.isFinite(t) && Math.abs(t) <= 8.64e15 ? new Date(t).toISOString() : "");

export function toCsv(records) {
  const lines = [CSV_HEADER];
  for (const r of records) {
    lines.push([
      r.name, r.url, r.category, r.subcategory, r.visits, iso(r.savedAt),
      r.categorySource, iso(r.lastVisitedAt), iso(r.updatedAt),
    ].map(cell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export function toJson(records, now) {
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, exportedAt: new Date(now).toISOString(), records }, null, 2);
}

// Spreadsheets save with a comma, a semicolon (many European locales) or a tab.
// The first line that has text decides; separators inside quotes do not count.
export function sniffDelimiter(text) {
  const src = String(text).replace(/^\uFEFF/, "");
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  let seen = false;
  for (const c of src) {
    if (c === '"') { quoted = !quoted; seen = true; }
    else if (quoted) continue;
    else if (c === "\n" || c === "\r") { if (seen) break; }
    else { if (c in counts) counts[c]++; if (c.trim()) seen = true; }
  }
  let best = ",";
  for (const d of [";", "\t"]) if (counts[d] > counts[best]) best = d;
  return best;
}

// RFC 4180: quoted fields may hold separators, quotes ("") and newlines.
export function parseCsv(text, delimiter = sniffDelimiter(text)) {
  const src = String(text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let any = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') { quoted = true; any = true; }
    else if (c === delimiter) { row.push(field); field = ""; any = true; }
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      if (any || field) { row.push(field); rows.push(row); }
      row = []; field = ""; any = false;
    } else { field += c; any = true; }
  }
  if (any || field) { row.push(field); rows.push(row); }
  return rows;
}

const BARE_DOMAIN = /^([\p{L}\p{N}-]+\.)+\p{L}{2,}(:\d+)?([/?#]\S*)?$/u;

// "figma.com/pricing" typed into a spreadsheet becomes "https://figma.com/pricing".
// Anything that already has a scheme, or does not look like a domain, is left alone.
export function fixUrl(value) {
  const s = String(value ?? "").trim();
  if (/^https?:\/\//i.test(s)) return s;
  return BARE_DOMAIN.test(s) ? `https://${s}` : s;
}

// The column with the most links. Bare domains count only when no column has full
// links, so a "Node.js" in a title column is never mistaken for one.
export function detectUrlColumn(rows) {
  for (const ok of [isSaveable, (c) => isSaveable(fixUrl(c)) && fixUrl(c) !== String(c).trim()]) {
    const counts = [];
    for (const row of rows) {
      row.forEach((c, i) => {
        if (ok(c)) counts[i] = (counts[i] || 0) + 1;
      });
    }
    let best = -1;
    let max = 0;
    counts.forEach((n, i) => { if (n > max) { max = n; best = i; } });
    if (best >= 0) return best;
  }
  return -1;
}
