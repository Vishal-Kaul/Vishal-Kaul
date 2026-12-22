import test from "node:test";
import assert from "node:assert/strict";
import { authUrl, tokenFrom } from "../sync/google.js";

test("authUrl asks only for files the extension created", () => {
  const u = new URL(authUrl("abc.apps.googleusercontent.com", "https://id.chromiumapp.org/"));
  assert.equal(u.origin + u.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(u.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file");
  assert.equal(u.searchParams.get("response_type"), "token");
  assert.equal(u.searchParams.get("prompt"), null);
  assert.equal(new URL(authUrl("a", "https://id.chromiumapp.org/", { silent: true })).searchParams.get("prompt"), "none");
  assert.equal(new URL(authUrl("a", "https://id.chromiumapp.org/", { silent: true, hint: "me@example.com" })).searchParams.get("login_hint"), "me@example.com");
});

test("tokenFrom reads the token, or says why there is none", () => {
  assert.deepEqual(tokenFrom("https://id.chromiumapp.org/#access_token=T&expires_in=3599&token_type=Bearer"), { token: "T", expiresIn: 3599 });
  assert.throws(() => tokenFrom("https://id.chromiumapp.org/#error=access_denied"), /access_denied/);
});
