// An in-memory Google for tests: the sign-in window, Drive's file list and the Sheets
// cells, behind the same two doors the extension uses (identity and fetch). Nothing here
// touches the network.
//
// createFakeGoogle is written with no outside references on purpose: a browser test sends
// its source text into the extension's worker and builds it there (see test/e2e/sync.spec.mjs).
export function createFakeGoogle({ now = () => Date.now(), email = "ada@example.com" } = {}) {
  const REDIRECT = "https://fake-extension-id.chromiumapp.org/";
  const files = new Map(); // id -> { id, name, owner, createdTime, trashed, tabs: Map(title -> rows), meta }
  const tokens = new Map(); // token -> { email, expiresAt }
  const state = {
    account: email, // the Google account signed in to this browser; null = signed out
    offline: false,
    silentWorks: true, // false: Google wants to show a window, so a silent renewal fails
    userCancels: false, // true: the user closes the sign-in window
    windows: 0, // sign-in windows shown to the user
    silentAttempts: 0,
    calls: [], // every request that reached "Google": "GET /drive/v3/files", ...
    failures: [], // { status, times, match, body, retryAfter }: answers given instead of the real one
    rowLimit: 0, // > 0: a tab's grid has this many rows and values:batchUpdate refuses to write below it until rows are added
    hang: false, // true: requests are never answered (they end only if the caller gives up)
    silentHangs: false, // true: a silent sign-in never comes back
    onRequest: null, // (call) => void, run as a request arrives: a person doing something at that very moment
    richCreate: true, // false: a create call that carries formatting is refused with 400
  };
  let seq = 0;
  const clone = (v) => JSON.parse(JSON.stringify(v));

  function issue(account) {
    const token = `token-${++seq}`;
    tokens.set(token, { email: account, expiresAt: now() + 3599 * 1000 });
    return token;
  }

  const identity = {
    getRedirectURL: () => REDIRECT,
    async launchWebAuthFlow({ url, interactive }) {
      if (state.offline) throw new Error("Authorization page could not be loaded.");
      const q = new URL(url).searchParams;
      const silent = q.get("prompt") === "none";
      if (silent || !interactive) {
        state.silentAttempts++;
        if (state.silentHangs) return new Promise(() => {});
        const hint = q.get("login_hint");
        // Proven on real Chrome: without the account named, Google answers interaction_required.
        if (!state.silentWorks || !state.account || !hint || hint !== state.account) return `${REDIRECT}#error=interaction_required`;
        return `${REDIRECT}#access_token=${issue(state.account)}&token_type=Bearer&expires_in=3599`;
      }
      state.windows++;
      if (state.userCancels || !state.account) throw new Error("The user did not approve access.");
      return `${REDIRECT}#access_token=${issue(state.account)}&token_type=Bearer&expires_in=3599`;
    },
  };

  function reply(status, body, headers = {}) {
    const text = body === null || body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }
  const problem = (status, message) => reply(status, { error: { code: status, message } });

  // "Library", "Library!A1", "'Library'!A5:F", "Library!5:9"
  function parseRange(range) {
    const m = /^(?:'((?:[^']|'')+)'|([^!]+?))(?:!(.*))?$/.exec(range);
    if (!m) return null;
    const title = (m[1] ? m[1].replace(/''/g, "'") : m[2]);
    const rest = m[3] || "";
    const cell = /^([A-Z]*)(\d*)(?::([A-Z]*)(\d*))?$/.exec(rest);
    if (!cell) return null;
    const col = (s) => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
    return {
      title,
      row: cell[2] ? Number(cell[2]) - 1 : 0,
      col: cell[1] ? col(cell[1]) - 1 : 0,
      endRow: cell[4] ? Number(cell[4]) - 1 : Infinity,
      endCol: cell[3] ? col(cell[3]) - 1 : Infinity,
    };
  }

  // What the API hands back: text as shown, no trailing empty cells or rows.
  function shown(rows) {
    const out = rows.map((r) => {
      const c = (r || []).map((x) => (x === null || x === undefined ? "" : String(x)));
      while (c.length && c.at(-1) === "") c.pop();
      return c;
    });
    while (out.length && !out.at(-1).length) out.pop();
    return out;
  }

  function put(rows, at, values) {
    values.forEach((line, i) => {
      const r = at.row + i;
      while (rows.length <= r) rows.push([]);
      (line || []).forEach((v, j) => {
        if (v === null || v === undefined) return; // null leaves the cell as it is
        const c = at.col + j;
        while (rows[r].length <= c) rows[r].push("");
        rows[r][c] = v;
      });
    });
  }

  function clear(rows, at) {
    for (let r = at.row; r < rows.length && r <= at.endRow; r++) {
      for (let c = at.col; c < rows[r].length && c <= at.endCol; c++) rows[r][c] = "";
    }
  }

  function visible(id, account) {
    const f = files.get(id);
    return f && f.owner === account ? f : null;
  }

  async function fetchFake(input, init = {}) {
    if (state.offline) throw new TypeError("Failed to fetch");
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const path = decodeURIComponent(url.pathname);
    const call = `${method} ${path}`;
    state.calls.push(call);
    if (state.hang) return new Promise((_, no) => { init.signal?.addEventListener("abort", () => no(new Error("aborted"))); });
    if (state.onRequest) state.onRequest(call);
    if (!["www.googleapis.com", "sheets.googleapis.com"].includes(url.host)) throw new TypeError(`unexpected host ${url.host}`);

    const planned = state.failures.find((f) => f.times > 0 && (!f.match || call.includes(f.match)));
    if (planned) {
      planned.times--;
      return reply(planned.status, planned.body ?? { error: { code: planned.status, message: "planned failure" } }, planned.retryAfter ? { "retry-after": String(planned.retryAfter) } : {});
    }

    const bearer = /^Bearer (.+)$/.exec(init.headers?.Authorization || init.headers?.authorization || "");
    const who = bearer && tokens.get(bearer[1]);
    if (!who || who.expiresAt <= now()) return problem(401, "Invalid Credentials");
    const account = who.email;
    const body = init.body ? JSON.parse(init.body) : {};

    if (url.host === "www.googleapis.com") {
      if (method === "GET" && path === "/drive/v3/about") return reply(200, { user: { emailAddress: account } });
      if (method === "GET" && path === "/drive/v3/files") {
        const q = url.searchParams.get("q") || "";
        const name = /name = '((?:[^'\\]|\\.)*)'/.exec(q);
        const wanted = name ? name[1].replace(/\\(.)/g, "$1") : null;
        const found = [...files.values()]
          .filter((f) => f.owner === account && (wanted === null || f.name === wanted) && (!/trashed = false/.test(q) || !f.trashed))
          .sort((a, b) => (a.createdTime < b.createdTime ? -1 : a.createdTime > b.createdTime ? 1 : 0));
        if (url.searchParams.get("orderBy") === "createdTime desc") found.reverse();
        return reply(200, { files: found.map((f) => ({ id: f.id, name: f.name, createdTime: f.createdTime, trashed: f.trashed, mimeType: "application/vnd.google-apps.spreadsheet" })) });
      }
      const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
      if (method === "GET" && one) {
        const f = visible(one[1], account);
        if (!f) return problem(404, `File not found: ${one[1]}.`);
        return reply(200, { id: f.id, name: f.name, trashed: f.trashed, createdTime: f.createdTime });
      }
      return problem(404, "no such endpoint in the fake");
    }

    if (method === "POST" && path === "/v4/spreadsheets") {
      const rich = JSON.stringify(body).includes("userEnteredFormat") || JSON.stringify(body).includes("columnMetadata");
      if (rich && !state.richCreate) return problem(400, "Invalid JSON payload received.");
      const id = `sheet-${++seq}`;
      const tabs = new Map();
      const meta = {};
      for (const s of body.sheets?.length ? body.sheets : [{ properties: { title: "Sheet1" } }]) {
        const rows = [];
        for (const grid of s.data || []) {
          put(rows, { row: grid.startRow || 0, col: grid.startColumn || 0 }, (grid.rowData || []).map((r) => (r.values || []).map((c) => c.userEnteredValue?.stringValue ?? c.userEnteredValue?.numberValue ?? "")));
        }
        tabs.set(s.properties.title, rows);
        meta[s.properties.title] = clone(s);
      }
      files.set(id, { id, name: body.properties?.title || "Untitled spreadsheet", owner: account, createdTime: new Date(now() + seq).toISOString(), trashed: false, tabs, meta });
      return reply(200, { spreadsheetId: id, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${id}/edit` });
    }

    const m = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(path);
    if (!m) return problem(404, "no such endpoint in the fake");
    const file = visible(m[1], account);
    if (!file) return problem(404, "Requested entity was not found.");
    const rest = m[2];
    const tab = (range) => {
      const at = parseRange(range);
      return at && file.tabs.has(at.title) ? { at, rows: file.tabs.get(at.title) } : null;
    };
    const cannot = (range) => problem(400, `Unable to parse range: ${range}`);
    file.grid ??= {};
    // rows in a tab's grid; 0 = it grows by itself
    const gridRows = (title) => file.grid[title] ?? state.rowLimit;

    if (method === "GET" && rest === "") {
      return reply(200, { spreadsheetId: file.id, sheets: [...file.tabs.keys()].map((title, i) => ({ properties: { title, sheetId: i, index: i, gridProperties: { rowCount: gridRows(title) || 1000, columnCount: 26 } } })) });
    }
    if (method === "POST" && rest === ":batchUpdate") {
      for (const r of body.requests || []) {
        const grow = r.appendDimension;
        if (grow) {
          const title = [...file.tabs.keys()][grow.sheetId];
          if (!title || grow.dimension !== "ROWS" || !(grow.length > 0)) return problem(400, "the fake only grows rows of a tab it has");
          file.grid[title] = (gridRows(title) || 1000) + grow.length;
          continue;
        }
        const title = r.addSheet?.properties?.title;
        if (!title) return problem(400, "the fake only knows addSheet and appendDimension");
        if (file.tabs.has(title)) return problem(400, `A sheet with the name "${title}" already exists.`);
        file.tabs.set(title, []);
      }
      return reply(200, { spreadsheetId: file.id, replies: [] });
    }
    if (method === "GET" && rest === "/values:batchGet") {
      const out = [];
      for (const range of url.searchParams.getAll("ranges")) {
        const t = tab(range);
        if (!t) return cannot(range);
        const rows = shown(t.rows);
        out.push(rows.length ? { range, majorDimension: "ROWS", values: rows } : { range, majorDimension: "ROWS" });
      }
      return reply(200, { spreadsheetId: file.id, valueRanges: out });
    }
    if (method === "POST" && rest === "/values:batchUpdate") {
      if (body.valueInputOption !== "RAW") return problem(400, "the fake expects valueInputOption RAW");
      for (const d of body.data || []) {
        const t = tab(d.range);
        if (!t) return cannot(d.range);
        const limit = gridRows(t.at.title);
        if (limit && t.at.row + d.values.length > limit) return problem(400, `Range (${d.range}) exceeds grid limits. Max rows: ${limit}`);
      }
      for (const d of body.data || []) { const t = tab(d.range); put(t.rows, t.at, d.values); }
      return reply(200, { spreadsheetId: file.id });
    }
    if (method === "POST" && rest === "/values:batchClear") {
      for (const range of body.ranges || []) if (!tab(range)) return cannot(range);
      for (const range of body.ranges || []) { const t = tab(range); clear(t.rows, t.at); }
      return reply(200, { spreadsheetId: file.id });
    }
    const append = /^\/values\/(.+):append$/.exec(rest);
    if (method === "POST" && append) {
      const t = tab(append[1]);
      if (!t) return cannot(append[1]);
      put(t.rows, { row: shown(t.rows).length, col: 0 }, body.values || []);
      return reply(200, { spreadsheetId: file.id });
    }
    return problem(404, "no such endpoint in the fake");
  }

  return {
    transport: { fetch: fetchFake, identity },
    state,
    files,
    // What a person does in Drive or in the Sheets app.
    sheets: (name) => [...files.values()].filter((f) => name === undefined || f.name === name),
    rows: (id, title) => files.get(id).tabs.get(title),
    shown: (id, title) => shown(files.get(id).tabs.get(title) || []),
    trash(id) { files.get(id).trashed = true; },
    remove(id) { files.delete(id); },
    removeTab(id, title) { files.get(id).tabs.delete(title); },
    expireTokens() { for (const t of tokens.values()) t.expiresAt = 0; },
    failNext(status, { times = 1, match = "", body, retryAfter } = {}) { state.failures.push({ status, times, match, body, retryAfter }); },
    // A second sheet with the library's name, as if made by hand or by a racing device.
    addSheet(name, tabs, createdTime) {
      const id = `sheet-${++seq}`;
      files.set(id, { id, name, owner: state.account, createdTime: createdTime || new Date(now() + seq).toISOString(), trashed: false, tabs: new Map(Object.entries(tabs)), meta: {} });
      return id;
    },
  };
}
