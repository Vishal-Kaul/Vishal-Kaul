// The smallest possible Google connection: sign in, then plain fetch calls.
// Scope is drive.file only: the extension can see and change nothing in the
// user's Drive except files it created itself.
import { GOOGLE_CLIENT_ID, GOOGLE_SCOPE } from "../lib/config.js";

export function authUrl(clientId, redirectUri, { silent = false, hint = "" } = {}) {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("response_type", "token");
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("scope", GOOGLE_SCOPE);
  if (silent) u.searchParams.set("prompt", "none");
  // With several Google accounts in the browser, a silent renewal must name one.
  if (hint) u.searchParams.set("login_hint", hint);
  return u.toString();
}

// Reads the access token out of the address Google sends the user back to.
export function tokenFrom(redirected) {
  const hash = new URLSearchParams(new URL(redirected).hash.slice(1));
  const token = hash.get("access_token");
  if (!token) throw new Error(hash.get("error") || "no token returned");
  return { token, expiresIn: Number(hash.get("expires_in")) || 0 };
}

export async function signIn({ silent = false, hint = "" } = {}) {
  if (!GOOGLE_CLIENT_ID) throw new Error("GOOGLE_CLIENT_ID is empty in lib/config.js");
  const url = authUrl(GOOGLE_CLIENT_ID, chrome.identity.getRedirectURL(), { silent, hint });
  return tokenFrom(await chrome.identity.launchWebAuthFlow({ url, interactive: !silent }));
}

export async function api(token, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// The signed-in address, readable with the drive.file scope alone.
export async function accountEmail(token) {
  const r = await api(token, "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)");
  return r.user.emailAddress;
}

// ---- the connection the sync keeps ----

// Why a sync step could not finish. `code` is what the rest of the sync acts on:
//   offline  no network, or Google could not be reached
//   auth     the sign-in has run out and cannot be renewed without the user
//   busy     Google asked us to slow down, or is having trouble; try again later
//   gone     the sheet is not there any more
//   bad      anything else
export class SyncError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

// How long one request to Google, or one silent sign-in, may take before it is given up
// and counted as "offline". Without a limit, one answer that never comes would hold up
// every later sync for as long as the worker lives.
export const REQUEST_TIMEOUT_MS = 30000;
// run(signal) must resolve or reject; after `ms` the signal is aborted and this rejects.
export function limited(run, ms = REQUEST_TIMEOUT_MS) {
  const ctl = new AbortController();
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => { ctl.abort(); no(new Error("timed out")); }, ms); });
  return Promise.race([run(ctl.signal), late]).finally(() => clearTimeout(timer));
}

const TOKEN_KEY = "googleToken";
// Renew when less than this is left, so a sync never starts with a token about to end.
export const RENEW_BEFORE_MS = 5 * 60000;
const DEFAULT_LIFE_S = 3600;
// What Google (or Chrome) says when only the user can fix the sign-in.
const NEEDS_USER = /interaction_required|login_required|consent_required|account_selection_required|access_denied|invalid_client|unauthorized_client|interaction required|did not approve/i;
const sameAccount = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
// Meta keys the sync owns. Disconnecting clears them all.
export const SYNC_META = ["syncEmail", "spreadsheetId", "syncedSheetId", "lastSyncAt", "lastSyncError", "syncState"];

// The real doors to Google. Tests pass their own (see test/fake-google.js).
export const realNet = () => ({
  fetch: (url, init) => fetch(url, init),
  identity: {
    getRedirectURL: () => chrome.identity.getRedirectURL(),
    launchWebAuthFlow: (details) => chrome.identity.launchWebAuthFlow(details),
  },
});

//   store    the library store; the account's address is remembered in its meta
//   session  chrome.storage.session: the token lives there and in memory, nowhere else
//   net      { fetch, identity }, read at each call so a test can swap them
//   write    runs a meta write; the worker passes its save queue
export function createAuth({ store, session, net, now = Date.now, write = (fn) => fn(), timeoutMs = REQUEST_TIMEOUT_MS }) {
  let cached; // undefined: not read from the session yet; null: none
  let renewing = null;
  let trouble = null; // "offline" | "auth" | null: why the last getToken gave nothing

  async function flow({ silent, hint = "" }) {
    if (!GOOGLE_CLIENT_ID) throw new Error("GOOGLE_CLIENT_ID is empty in lib/config.js");
    const url = authUrl(GOOGLE_CLIENT_ID, net.identity.getRedirectURL(), { silent, hint });
    return tokenFrom(await net.identity.launchWebAuthFlow({ url, interactive: !silent }));
  }

  async function remember({ token, expiresIn }) {
    cached = { token, expiresAt: now() + (expiresIn > 0 ? expiresIn : DEFAULT_LIFE_S) * 1000 };
    try { await session.set({ [TOKEN_KEY]: cached }); } catch { /* memory is enough for now */ }
    return token;
  }

  async function current() {
    if (cached === undefined) {
      try { cached = (await session.get(TOKEN_KEY))[TOKEN_KEY] || null; } catch { cached = null; }
    }
    return cached;
  }

  async function forget() {
    cached = null;
    try { await session.remove(TOKEN_KEY); } catch { /* nothing to remove */ }
  }

  // One silent renewal at a time. Gives the new token, or null. Never opens a window.
  function renew() {
    renewing ??= (async () => {
      try {
        const email = (await store.getMeta()).syncEmail;
        if (!email) return null;
        const token = await remember(await limited(() => flow({ silent: true, hint: email }), timeoutMs));
        trouble = null;
        return token;
      } catch (e) {
        trouble = NEEDS_USER.test(String(e?.message || e)) ? "auth" : "offline";
        return null;
      } finally {
        renewing = null;
      }
    })();
    return renewing;
  }

  return {
    // A token good for at least a few more minutes, or null. Never throws, never asks.
    async getToken() {
      try {
        if (!(await store.getMeta()).syncEmail) return null;
        const t = await current();
        if (t && t.expiresAt - now() > RENEW_BEFORE_MS) { trouble = null; return t.token; }
        return await renew();
      } catch {
        return null;
      }
    },
    // After Google refused a token that looked fine: drop it and try one silent renewal.
    async renewNow() {
      try {
        if (!renewing) await forget();
        return await renew();
      } catch {
        return null;
      }
    },
    problem: () => trouble,

    // The one step that shows Google's window, so it must follow a click. `given` is
    // { token, expiresIn } when an extension page ran the sign-in itself.
    // Resolves to { ok: true, email } or { ok: false, error }; never throws.
    async connect(given) {
      let got;
      try {
        got = given?.token ? { token: given.token, expiresIn: Number(given.expiresIn) || 0 } : await flow({ silent: false });
      } catch (e) {
        const said = String(e?.message || e);
        return { ok: false, error: /could not be loaded|network|offline/i.test(said) ? "offline" : "cancelled" };
      }
      let email;
      try {
        const { res, text } = await limited(async (signal) => {
          const res = await net.fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", { headers: { Authorization: `Bearer ${got.token}` }, signal });
          return { res, text: await res.text() };
        }, timeoutMs);
        if (!res.ok) return { ok: false, error: `Google answered ${res.status}` };
        email = JSON.parse(text).user.emailAddress;
      } catch {
        return { ok: false, error: "offline" };
      }
      if (!email) return { ok: false, error: "Google did not say which account this is" };
      await write(async () => {
        const meta = await store.getMeta();
        // Another account has another Drive: the sheet remembered for the first is not in it.
        const patch = meta.syncEmail && !sameAccount(meta.syncEmail, email) ? Object.fromEntries(SYNC_META.map((k) => [k, null])) : {};
        await store.setMeta({ ...patch, syncEmail: email });
      });
      await remember(got);
      trouble = null;
      return { ok: true, email };
    },

    // Forgets the connection on this computer. The sheet in Drive and the library here
    // are not touched.
    async disconnect() {
      await forget();
      trouble = null;
      await write(() => store.setMeta(Object.fromEntries(SYNC_META.map((k) => [k, null]))));
    },
  };
}
