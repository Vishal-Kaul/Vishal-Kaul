// The library's one Google Sheet: find it or make it, read every row, write every row.
// A whole-sheet read and a whole-sheet write per sync is fine, because the merge gives
// the same answer in whatever order devices read and write.
import { SyncError, limited, REQUEST_TIMEOUT_MS } from "./google.js";
import { LIBRARY_TAB, SYNC_TAB, LIBRARY_HEADER, SYNC_HEADER, sheetTitle, sameCells } from "../lib/sheet-rows.js";

const DRIVE = "https://www.googleapis.com/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
// Tried again straight away, a little later each time; after that the sync gives up
// until its next turn.
export const RETRY_WAITS_MS = [1000, 4000];
const MAX_RETRY_AFTER_MS = 20000;
// Rows sent in one write request. A big library goes up in several requests of this size.
export const WRITE_ROWS = 2000;
// Site, Link, Category, Visits, Saved, Sync data
const WIDTHS = [260, 320, 170, 70, 100, 120];

export const sheetUrl = (id) => (id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : null);
const quote = (tab) => `'${tab.replace(/'/g, "''")}'`;
const rateLimited = (status, text) => status === 429 || (status === 403 && /rateLimitExceeded|RATE_LIMIT_EXCEEDED|quotaExceeded/i.test(text));

export function createSheets({ net, auth, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), title = sheetTitle(), timeoutMs = REQUEST_TIMEOUT_MS }) {
  // One call to Google. Resolves with the parsed answer or throws a SyncError.
  //   sheet: the call names the library sheet, so 403 or 404 means that sheet is gone
  async function call(url, { method = "GET", body, sheet = false } = {}) {
    let token = await auth.getToken();
    let renewed = false;
    let tries = 0;
    for (;;) {
      if (!token) throw new SyncError(auth.problem() === "offline" ? "offline" : "auth");
      let res;
      let text;
      try {
        const bearer = token;
        ({ res, text } = await limited(async (signal) => {
          const res = await net.fetch(url, {
            method,
            headers: { Authorization: `Bearer ${bearer}`, ...(body ? { "Content-Type": "application/json" } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal,
          });
          return { res, text: await res.text() };
        }, timeoutMs));
      } catch {
        throw new SyncError("offline");
      }
      if (res.ok) {
        try { return text ? JSON.parse(text) : null; } catch { throw new SyncError("bad", "Google's answer could not be read"); }
      }
      if (res.status === 401) {
        // The token ran out early or was withdrawn: renew once, quietly, then stop.
        if (renewed) throw new SyncError("auth");
        renewed = true;
        token = await auth.renewNow();
        continue;
      }
      if (rateLimited(res.status, text) || res.status >= 500) {
        if (tries >= RETRY_WAITS_MS.length) throw new SyncError("busy", `Google answered ${res.status}`);
        const asked = Number(res.headers?.get?.("retry-after")) * 1000;
        await sleep(asked > 0 ? Math.min(asked, MAX_RETRY_AFTER_MS) : RETRY_WAITS_MS[tries]);
        tries++;
        continue;
      }
      if (sheet && (res.status === 403 || res.status === 404)) throw new SyncError("gone", `Google answered ${res.status}`);
      throw new SyncError("bad", `Google answered ${res.status}: ${text.replace(/\s+/g, " ").slice(0, 120)}`);
    }
  }

  const headerCells = (names) => names.map((h) => ({ userEnteredValue: { stringValue: h }, userEnteredFormat: { textFormat: { bold: true } } }));
  // Made for a phone: a bold header that stays put, columns wide enough to read, and the
  // machine column and the deletions tab out of sight.
  const dressed = () => ({
    properties: { title },
    sheets: [
      {
        properties: { title: LIBRARY_TAB, gridProperties: { frozenRowCount: 1 } },
        data: [{
          startRow: 0, startColumn: 0,
          rowData: [{ values: headerCells(LIBRARY_HEADER) }],
          columnMetadata: WIDTHS.map((pixelSize, i) => (i === LIBRARY_HEADER.length - 1 ? { pixelSize, hiddenByUser: true } : { pixelSize })),
        }],
      },
      {
        properties: { title: SYNC_TAB, hidden: true, gridProperties: { frozenRowCount: 1 } },
        data: [{ startRow: 0, startColumn: 0, rowData: [{ values: headerCells(SYNC_HEADER) }] }],
      },
    ],
  });
  const plain = () => ({ properties: { title }, sheets: [{ properties: { title: LIBRARY_TAB } }, { properties: { title: SYNC_TAB } }] });

  const batchGet = (id) => call(`${SHEETS}/${id}/values:batchGet?ranges=${encodeURIComponent(quote(LIBRARY_TAB))}&ranges=${encodeURIComponent(quote(SYNC_TAB))}`, { sheet: true });

  return {
    title,
    // The library sheet this account already has, or null. With two of the same name
    // (two computers connected in the same minute), everyone picks the oldest.
    async find() {
      const q = `name = '${title.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and trashed = false`;
      const r = await call(`${DRIVE}/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=${encodeURIComponent("files(id,name,createdTime,mimeType)")}`);
      const found = (r?.files || [])
        .filter((f) => f.id && (!f.mimeType || f.mimeType === "application/vnd.google-apps.spreadsheet"))
        .sort((a, b) => String(a.createdTime || "").localeCompare(String(b.createdTime || "")) || String(a.id).localeCompare(String(b.id)));
      return found[0]?.id || null;
    },

    async create() {
      let made;
      try {
        made = await call(SHEETS, { method: "POST", body: dressed() });
      } catch (e) {
        // If Google will not take the formatting, a plain sheet still syncs.
        if (e.code !== "bad") throw e;
        made = await call(SHEETS, { method: "POST", body: plain() });
      }
      if (!made?.spreadsheetId) throw new SyncError("bad", "Google did not return the new sheet");
      return made.spreadsheetId;
    },

    // False when the user deleted the sheet or put it in the bin. A binned sheet can still
    // be read and written, but no other computer will find it, so it counts as gone.
    async alive(id) {
      try {
        const f = await call(`${DRIVE}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent("id,trashed")}`, { sheet: true });
        return !f?.trashed;
      } catch (e) {
        if (e.code === "gone") return false;
        throw e;
      }
    },

    // Every row of both tabs: { library, sync }, as lib/sheet-rows.js fromSheet takes them.
    async read(id) {
      let r;
      try {
        r = await batchGet(id);
      } catch (e) {
        if (e.code !== "bad") throw e;
        // A tab was renamed or deleted. Put back what is missing and read again; the rows
        // return from the computers that have them.
        const have = new Set(((await call(`${SHEETS}/${id}?fields=${encodeURIComponent("sheets.properties.title")}`, { sheet: true }))?.sheets || []).map((s) => s.properties?.title));
        const missing = [LIBRARY_TAB, SYNC_TAB].filter((t) => !have.has(t));
        if (!missing.length) throw e;
        await call(`${SHEETS}/${id}:batchUpdate`, { method: "POST", sheet: true, body: { requests: missing.map((t) => ({ addSheet: { properties: { title: t } } })) } });
        r = await batchGet(id);
      }
      return { library: r?.valueRanges?.[0]?.values || [], sync: r?.valueRanges?.[1]?.values || [] };
    },

    // Makes the sheet hold `wanted` ({ library, sync } from toSheet). `had` is what read()
    // returned; a tab that already says the same is not sent. Returns how many tabs were written.
    // Rows are only ever written over or added. Nothing is cleared until the new rows are
    // in, so a write Google refuses leaves the sheet as it was.
    async write(id, wanted, had = {}) {
      const tabs = [[LIBRARY_TAB, wanted.library, had.library], [SYNC_TAB, wanted.sync, had.sync]].filter(([, want, was]) => !sameCells(was || [], want));
      if (!tabs.length) return 0;
      // A few thousand rows per request; a small library is one request for both tabs.
      const requests = [[]];
      let filled = 0;
      for (const [tab, values] of tabs) {
        for (let at = 0; at < values.length; at += WRITE_ROWS) {
          const part = values.slice(at, at + WRITE_ROWS);
          if (filled && filled + part.length > WRITE_ROWS) { requests.push([]); filled = 0; }
          requests.at(-1).push({ range: `${quote(tab)}!A${at + 1}`, values: part });
          filled += part.length;
        }
      }
      // Gives each tab at least as many rows as will be written to it.
      const makeRoom = async () => {
        const meta = await call(`${SHEETS}/${id}?fields=${encodeURIComponent("sheets.properties(sheetId,title,gridProperties.rowCount)")}`, { sheet: true });
        const grow = [];
        for (const [tab, values] of tabs) {
          const p = (meta?.sheets || []).map((x) => x.properties).find((x) => x?.title === tab);
          const short = p ? values.length - (p.gridProperties?.rowCount || 0) : 0;
          if (short > 0) grow.push({ appendDimension: { sheetId: p.sheetId, dimension: "ROWS", length: short } });
        }
        if (grow.length) await call(`${SHEETS}/${id}:batchUpdate`, { method: "POST", sheet: true, body: { requests: grow } });
      };
      const send = (data) => call(`${SHEETS}/${id}/values:batchUpdate`, { method: "POST", sheet: true, body: { valueInputOption: "RAW", data } });
      // A request that starts below the grid's last row is refused, so a write in several
      // requests makes room first. A single request is tried as it is, and only if Google
      // refuses it is the grid made bigger and the same request sent once more.
      let roomy = requests.length > 1;
      if (roomy) await makeRoom();
      for (const data of requests) {
        try {
          await send(data);
        } catch (e) {
          if (e.code !== "bad" || roomy) throw e;
          roomy = true;
          await makeRoom();
          await send(data);
        }
      }
      // Rows below the new last row are left over from a longer sheet: clear them.
      const tails = tabs.filter(([, want, was]) => (was || []).length > want.length).map(([tab, want, was]) => `${quote(tab)}!${want.length + 1}:${was.length}`);
      if (tails.length) await call(`${SHEETS}/${id}/values:batchClear`, { method: "POST", sheet: true, body: { ranges: tails } });
      return tabs.length;
    },
  };
}
