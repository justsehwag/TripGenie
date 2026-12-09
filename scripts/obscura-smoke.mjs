// Opt-in live smoke test for the Obscura sidecar. NOT part of vitest (vitest only collects test/**).
//
// Usage (from the app root):
//   node scripts/obscura-smoke.mjs [https://example.com/]
// Env:
//   OBSCURA_BASE_URL (required, https, e.g. https://search.example.com/obscura)
//   OBSCURA_AUTH_TOKEN (required)
//   OBSCURA_SECRET_HEADER_NAME / OBSCURA_SECRET_HEADER_VALUE (optional pair, Caddy header)
//
// Prints only status, textChars and finalUrlSameHost per check. Never prints page text, tokens or URLs.
// Exits 1 on any failure.

const base = (process.env.OBSCURA_BASE_URL || "").trim();
const token = (process.env.OBSCURA_AUTH_TOKEN || "").trim();
const hName = (process.env.OBSCURA_SECRET_HEADER_NAME || "").trim();
const hValue = (process.env.OBSCURA_SECRET_HEADER_VALUE || "").trim();
const pageUrl = (process.argv[2] || "https://example.com/").trim();

function fail(msg) {
  console.error(`FAIL ${msg}`);
  process.exit(1);
}

let baseUrl;
let target;
try {
  baseUrl = new URL(base);
  target = new URL(pageUrl);
} catch {
  fail("OBSCURA_BASE_URL or the page URL is not a valid URL");
}
if (baseUrl.protocol !== "https:") fail("OBSCURA_BASE_URL must be https");
if (target.protocol !== "https:") fail("page URL must be https");
if (!token) fail("OBSCURA_AUTH_TOKEN is not set");
if (Boolean(hName) !== Boolean(hValue)) fail("set both OBSCURA_SECRET_HEADER_NAME and OBSCURA_SECRET_HEADER_VALUE, or neither");

const endpoint = `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, "")}/v1/render`;
const host = target.hostname.toLowerCase();
const pair = host.startsWith("www.") ? host.slice(4) : `www.${host}`;

async function render(kind) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };
  if (hName) headers[hName] = hValue;
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      url: target.toString(),
      allowedHosts: [host, pair],
      timeoutMs: 8000,
      userAgent: "TripGenieBot/1.0 (+https://example.com/tripgenie-bot)",
      kind,
    }),
  });
  if (!res.ok) return { ok: false, httpStatus: res.status };
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, httpStatus: res.status };
  }
  return { ok: true, httpStatus: res.status, body };
}

function sameHost(finalUrl) {
  try {
    const h = new URL(finalUrl).hostname.toLowerCase();
    return h === host || h === pair;
  } catch {
    return false;
  }
}

const results = [];
for (const kind of ["page", "robots"]) {
  let r;
  try {
    r = await render(kind);
  } catch {
    r = { ok: false, httpStatus: 0 };
  }
  if (!r.ok) {
    results.push({ kind, pass: false, status: r.httpStatus, textChars: 0, finalUrlSameHost: false });
    continue;
  }
  const b = r.body ?? {};
  const textChars = typeof b.text === "string" ? b.text.length : 0;
  const same = typeof b.finalUrl === "string" && sameHost(b.finalUrl);
  const statusOk = Number.isInteger(b.status) && b.status >= 200 && b.status < 300;
  // robots.txt may legitimately be missing (404) or empty; the page must have text.
  const pass =
    same &&
    (kind === "page"
      ? statusOk && textChars > 0
      : Number.isInteger(b.status) && (statusOk || b.status === 404 || b.status === 410));
  results.push({ kind, pass, status: b.status ?? r.httpStatus, textChars, finalUrlSameHost: same });
}

for (const r of results) {
  console.log(`${r.pass ? "PASS" : "FAIL"} ${r.kind} status=${r.status} textChars=${r.textChars} finalUrlSameHost=${r.finalUrlSameHost}`);
}
const allPass = results.every((r) => r.pass);
console.log(allPass ? "SMOKE PASS" : "SMOKE FAIL");
process.exit(allPass ? 0 : 1);
