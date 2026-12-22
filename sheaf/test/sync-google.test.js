import test from "node:test";
import assert from "node:assert/strict";
import { createAuth } from "../sync/google.js";
import { createStore, memoryArea } from "../lib/store.js";
import { savePage } from "../lib/save.js";
import { createFakeGoogle } from "./fake-google.js";
import { makeClock } from "./sync-device.js";

const MIN = 60000;
function setup(opts) {
  const clock = makeClock();
  const fake = createFakeGoogle({ now: clock.now, ...opts });
  const area = memoryArea();
  const session = memoryArea();
  const store = createStore(area);
  const auth = createAuth({ store, session, net: fake.transport, now: clock.now });
  return { clock, fake, area, session, store, auth };
}

test("connect signs in with one window, remembers the account, and keeps the token out of the library's storage", async () => {
  const { fake, area, session, store, auth } = setup();
  const r = await auth.connect();
  assert.deepEqual(r, { ok: true, email: "ada@example.com" });
  assert.equal(fake.state.windows, 1);
  assert.equal((await store.getMeta()).syncEmail, "ada@example.com");
  const token = await auth.getToken();
  assert.match(token, /^token-/);
  assert.ok(!JSON.stringify(await area.get(null)).includes(token), "the token must not be in storage.local");
  assert.ok(JSON.stringify(await session.get(null)).includes(token), "the token is kept for the browser session");
});

test("a token with time left is handed out as it is, with no call to Google", async () => {
  const { clock, fake, auth } = setup();
  await auth.connect();
  const first = await auth.getToken();
  clock.tick(30 * MIN);
  assert.equal(await auth.getToken(), first);
  assert.equal(fake.state.silentAttempts, 0);
});

test("a token close to its end is renewed silently, naming the connected account", async () => {
  const { clock, fake, auth } = setup();
  await auth.connect();
  const first = await auth.getToken();
  clock.tick(56 * MIN);
  const [a, b] = await Promise.all([auth.getToken(), auth.getToken()]);
  assert.notEqual(a, first);
  assert.equal(a, b, "two callers share one renewal");
  assert.equal(fake.state.silentAttempts, 1);
  assert.equal(fake.state.windows, 1, "no second window");
});

test("the token survives the worker being restarted within the browser session", async () => {
  const { clock, fake, store, session, auth } = setup();
  await auth.connect();
  const token = await auth.getToken();
  const again = createAuth({ store, session, net: fake.transport, now: clock.now });
  assert.equal(await again.getToken(), token);
});

test("when the silent renewal fails, getToken gives null: no error, no window", async () => {
  const { clock, fake, auth } = setup();
  await auth.connect();
  clock.tick(61 * MIN);
  fake.state.silentWorks = false;
  assert.equal(await auth.getToken(), null);
  assert.equal(auth.problem(), "auth");
  assert.equal(fake.state.windows, 1);
  // and with no network at all it is "offline", which is not a reason to ask the user anything
  fake.state.silentWorks = true;
  fake.state.offline = true;
  assert.equal(await auth.getToken(), null);
  assert.equal(auth.problem(), "offline");
  fake.state.offline = false;
  assert.match(await auth.getToken(), /^token-/);
  assert.equal(auth.problem(), null);
});

test("getToken is null before anything is connected, and never opens a window", async () => {
  const { fake, auth } = setup();
  assert.equal(await auth.getToken(), null);
  assert.equal(fake.state.windows, 0);
  assert.equal(fake.state.silentAttempts, 0);
});

test("closing the sign-in window, or being offline, leaves everything as it was", async () => {
  const { fake, store, auth } = setup();
  fake.state.userCancels = true;
  const r = await auth.connect();
  assert.equal(r.ok, false);
  assert.equal(r.error, "cancelled");
  assert.equal((await store.getMeta()).syncEmail ?? null, null);
  fake.state.userCancels = false;
  fake.state.offline = true;
  assert.deepEqual(await auth.connect(), { ok: false, error: "offline" });
});

test("a page that ran the sign-in itself can hand its token over", async () => {
  const { fake, store, auth } = setup();
  const url = await fake.transport.identity.launchWebAuthFlow({ url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", interactive: true });
  const token = new URLSearchParams(new URL(url).hash.slice(1)).get("access_token");
  assert.deepEqual(await auth.connect({ token, expiresIn: 3599 }), { ok: true, email: "ada@example.com" });
  assert.equal(await auth.getToken(), token);
  assert.equal((await store.getMeta()).syncEmail, "ada@example.com");
});

test("disconnect forgets the account, the sheet and the token, and leaves the library alone", async () => {
  const { session, store, auth } = setup();
  await savePage(store, { url: "https://example.com/a", signals: { url: "https://example.com/a", title: "A" } }, 1000);
  await auth.connect();
  await store.setMeta({ spreadsheetId: "sheet-9", syncedSheetId: "sheet-9", lastSyncAt: 5, lastSyncError: "x", syncState: "error" });
  await auth.getToken();
  await auth.disconnect();
  const meta = await store.getMeta();
  for (const k of ["syncEmail", "spreadsheetId", "syncedSheetId", "lastSyncAt", "lastSyncError", "syncState"]) assert.equal(meta[k] ?? null, null, k);
  assert.deepEqual(await session.get(null), {});
  assert.equal(await auth.getToken(), null);
  assert.equal((await store.all()).length, 1);
  assert.ok(meta.deviceId);
});

test("connecting a different account forgets the first account's sheet", async () => {
  const { fake, store, auth } = setup();
  await auth.connect();
  await store.setMeta({ spreadsheetId: "sheet-9", syncedSheetId: "sheet-9" });
  await auth.connect(); // the same account again keeps the sheet
  assert.equal((await store.getMeta()).spreadsheetId, "sheet-9");
  fake.state.account = "grace@example.com";
  assert.deepEqual(await auth.connect(), { ok: true, email: "grace@example.com" });
  const meta = await store.getMeta();
  assert.equal(meta.spreadsheetId ?? null, null);
  assert.equal(meta.syncedSheetId ?? null, null);
});
