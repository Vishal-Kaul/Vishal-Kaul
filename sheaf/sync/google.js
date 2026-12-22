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
