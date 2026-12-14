import test from "node:test";
import assert from "node:assert/strict";
import { normalizeUrl, isSaveable, displayLink } from "../lib/url-key.js";

test("equivalent URLs normalize identically", () => {
  assert.equal(
    normalizeUrl("HTTPS://WWW.Example.com/Path/?utm_source=x&fbclid=1#top"),
    normalizeUrl("http://example.com/Path"),
  );
});

test("meaningful query params distinguish URLs", () => {
  assert.notEqual(normalizeUrl("https://a.com/?id=2"), normalizeUrl("https://a.com/?id=3"));
});

test("root keeps its slash", () => {
  assert.equal(normalizeUrl("https://a.com"), normalizeUrl("https://a.com/"));
  assert.ok(normalizeUrl("https://a.com").endsWith("/"));
});

test("tracking params are stripped", () => {
  for (const p of ["ref_src", "si", "gclid", "mc_cid", "mc_eid", "igshid", "_hsenc", "_hsmi", "utm_campaign", "fbclid"]) {
    assert.equal(normalizeUrl(`https://a.com/x?${p}=1`), normalizeUrl("https://a.com/x"), p);
  }
});

test("query param order does not matter", () => {
  assert.equal(normalizeUrl("https://a.com/?b=1&a=2"), normalizeUrl("https://a.com/?a=2&b=1"));
});

test("unsaveable URLs", () => {
  for (const u of [
    "chrome://newtab", "chrome-extension://x/y", "https://chromewebstore.google.com/detail/x",
    "https://chrome.google.com/webstore/detail/x", "file:///a", "about:blank", "", "not a url",
    "data:text/html,hi", "javascript:alert(1)", "view-source:https://a.com", "edge://settings",
  ]) {
    assert.equal(isSaveable(u), false, u);
    assert.equal(normalizeUrl(u), null, u);
  }
  assert.equal(isSaveable("https://example.com/a"), true);
  assert.equal(isSaveable("http://example.com/a"), true);
});

test("displayLink", () => {
  assert.equal(
    displayLink("https://www.nngroup.com/articles/card-sorting-definition/"),
    "nngroup.com/articles/card-sorting-definition",
  );
  assert.equal(displayLink("https://a.com/"), "a.com");
});

test("hash routes (#/ and #!) are part of the key", () => {
  assert.notEqual(normalizeUrl("https://app.example.com/#/projects/alpha"), normalizeUrl("https://app.example.com/#/projects/beta"));
  assert.equal(normalizeUrl("https://app.example.com/#/projects/alpha"), "https://app.example.com/#/projects/alpha");
  assert.equal(normalizeUrl("http://www.example.com/app/?utm_source=x&b=1#!/inbox"), "https://example.com/app?b=1#!/inbox");
  assert.notEqual(normalizeUrl("https://a.com/#!/one"), normalizeUrl("https://a.com/#!/two"));
});

test("plain anchors are still dropped", () => {
  for (const h of ["#top", "#", "#section-2", "#a/b", "#:~:text=hello"]) {
    assert.equal(normalizeUrl(`https://a.com/x${h}`), "https://a.com/x", h);
  }
});

test("ref is a real parameter, not tracking", () => {
  assert.notEqual(normalizeUrl("https://a.com/x?ref=main"), normalizeUrl("https://a.com/x?ref=dev"));
  assert.equal(normalizeUrl("https://a.com/x?ref=main"), "https://a.com/x?ref=main");
});

// Keys written by 0.1.0. They must never change for URLs without "ref" and
// without a "#/" or "#!" fragment, or saved pages stop matching.
test("keys from 0.1.0 are unchanged", () => {
  const frozen = [
    ["HTTPS://WWW.Example.com/Path/?utm_source=x&fbclid=1#top", "https://example.com/Path"],
    ["http://example.com", "https://example.com/"],
    ["https://a.com/?b=1&a=2", "https://a.com/?a=2&b=1"],
    ["https://a.com:8443/x/y//?q=a%20b&si=1", "https://a.com:8443/x/y?q=a+b"],
    ["http://a.com:80/x?ref_src=t&gclid=1&mc_cid=2&mc_eid=3&igshid=4&_hsenc=5&_hsmi=6", "https://a.com/x"],
    ["https://www.youtube.com/watch?v=abc&t=10s", "https://youtube.com/watch?t=10s&v=abc"],
    ["https://a.com/docs/#install", "https://a.com/docs"],
    ["http://127.0.0.1:5173/page.html", "https://127.0.0.1:5173/page.html"],
  ];
  for (const [url, key] of frozen) assert.equal(normalizeUrl(url), key, url);
});

test("displayLink shows the hash route", () => {
  assert.equal(displayLink("https://www.app.example.com/#/projects/alpha"), "app.example.com/#/projects/alpha");
  assert.equal(displayLink("https://a.com/x#top"), "a.com/x");
});

test("displayLink shows non-English paths as written, not percent-encoded", () => {
  assert.equal(displayLink("https://ja.wikipedia.org/wiki/%E6%9D%B1%E4%BA%AC"), "ja.wikipedia.org/wiki/東京");
  assert.equal(displayLink("https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D9%82%D8%A7%D9%87%D8%B1%D8%A9?x=1"), "ar.wikipedia.org/wiki/القاهرة?x=1");
  assert.equal(displayLink("https://a.com/caf%C3%A9/menu"), "a.com/café/menu");
});

test("displayLink keeps the encoded form when decoding would mislead", () => {
  assert.equal(displayLink("https://a.com/a%2Fb%3Fc%23d"), "a.com/a%2Fb%3Fc%23d"); // reserved characters stay encoded
  assert.equal(displayLink("https://a.com/%E6%9D"), "a.com/%E6%9D"); // broken encoding
  assert.equal(displayLink("https://a.com/x%0Ay"), "a.com/x%0Ay"); // control characters
  assert.equal(displayLink("https://a.com/%E2%80%AEgpj.exe"), "a.com/%E2%80%AEgpj.exe"); // direction override
  assert.equal(displayLink("https://a.com/a%20b"), "a.com/a%20b"); // a space would look like two links
});
