const BLOCKED_PROTOCOLS = new Set([
  "chrome:", "chrome-extension:", "chrome-untrusted:", "edge:", "about:", "data:",
  "javascript:", "view-source:", "file:", "devtools:", "blob:",
]);
const BLOCKED_HOSTS = ["chromewebstore.google.com"];
const TRACKING = new Set([
  "ref_src", "si", "gclid", "fbclid", "mc_cid", "mc_eid", "igshid", "_hsenc", "_hsmi",
]);

function parse(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (BLOCKED_PROTOCOLS.has(u.protocol)) return null;
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (BLOCKED_HOSTS.includes(host)) return null;
  if (host === "chrome.google.com" && u.pathname.startsWith("/webstore")) return null;
  return u;
}

export function isSaveable(url) {
  return parse(url) !== null;
}

export function normalizeUrl(url) {
  const u = parse(url);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const kept = [];
  for (const [k, v] of u.searchParams) {
    const key = k.toLowerCase();
    if (key.startsWith("utm_") || TRACKING.has(key)) continue;
    kept.push([k, v]);
  }
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const search = new URLSearchParams(kept).toString();
  let path = u.pathname;
  if (path.length > 1) path = path.replace(/\/+$/, "") || "/";
  const port = u.port && u.port !== "80" && u.port !== "443" ? `:${u.port}` : "";
  // Hash routes ("#/inbox", "#!/inbox") are different pages; plain anchors are not.
  const hash = u.hash.startsWith("#/") || u.hash.startsWith("#!") ? u.hash : "";
  return `https://${host}${port}${path}${search ? `?${search}` : ""}${hash}`;
}

// Spaces, control characters and text-direction overrides would make a link read as
// something it is not, so a path containing any of them stays percent-encoded.
const MISLEADING = /[\s\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

// "/wiki/%E6%9D%B1%E4%BA%AC" reads as "/wiki/東京". Display only: keys and hrefs stay encoded.
function readablePath(path) {
  try {
    const decoded = decodeURI(path);
    return MISLEADING.test(decoded) ? path : decoded;
  } catch {
    return path;
  }
}

export function displayLink(url) {
  const n = normalizeUrl(url);
  if (!n) return String(url);
  const u = new URL(n);
  const path = u.pathname === "/" ? "" : readablePath(u.pathname);
  return `${u.host}${path || (u.hash ? "/" : "")}${u.search}${u.hash}`;
}
