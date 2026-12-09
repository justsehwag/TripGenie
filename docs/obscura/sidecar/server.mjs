// TripGenie Obscura sidecar. Dependency-free, Node 22 (built-in fetch/WebSocket/http/crypto only).
//
// Endpoints: POST /v1/render, GET /healthz. Nothing else.
//   POST /v1/render  Authorization: Bearer <OBSCURA_AUTH_TOKEN>
//     body: { url, allowedHosts, timeoutMs, userAgent, kind: "page" | "robots" }
//     200:  { finalUrl, status, title, text, method, retryAfterSec? }   (shape read by lib/providers/obscura.ts parseRenderResponse)
//     4xx/5xx: { error: "<fixed code>" }  (401 bad token, 400 bad request, 429 over cap, 502 blocked navigation/failed, 504 timeout)
//
// Environment:
//   OBSCURA_AUTH_TOKEN          required, >= 32 chars, Bearer token expected from the app
//   OBSCURA_CDP_TOKEN           required, sent to Obscura as "Authorization: Bearer" on the CDP WebSocket
//   OBSCURA_CDP_URL             default ws://obscura:9222 (internal Docker network only)
//   SIDECAR_PORT                default 8787
//   SIDECAR_MAX_CONCURRENCY     default 2 (1..4); above the cap -> 429
//
// Logging: counts only. No URL, host, page text, title or error message is ever logged.
//
// ---------------------------------------------------------------------------------------------
// Verified against https://github.com/h4ckf0r0day/obscura (README, docs/Environment-variables.md,
// docs/Use-with-Puppeteer.md, docs/Run-in-production-at-scale.md, docs/Intercept-and-modify-requests.md):
//   - CDP server via `obscura serve --port 9222 [--workers N] [--obey-robots]`; --stealth is off by default and
//     is NOT used here.
//   - OBSCURA_CDP_TOKEN: bearer token for CDP discovery and WebSocket, sent as "Authorization: Bearer <token>"
//     in the CDP client's headers; >= 32 bytes required on a non-loopback bind.
//   - Implemented CDP methods listed in the README: Target.createTarget/closeTarget/attachToTarget/
//     createBrowserContext/disposeBrowserContext, Page.navigate, Runtime.evaluate, Network.enable/
//     setUserAgentOverride, Fetch.enable/continueRequest/failRequest, LP.getMarkdown.
//   - Fetch interception pauses main-DOCUMENT HTTP requests before transport (so subresources are not paused).
//   - Network events share request ids with Network.getResponseBody (docs/Use-with-Puppeteer.md).
//   - Obscura's own SSRF guard rejects private/loopback/link-local targets at DNS time (default on).
//   - Separate CDP connections run on separate threads; pages on one connection serialise JS.
//   - Puppeteer connects with browserWSEndpoint "ws://host:9222" (README also shows /devtools/browser).
//
// NOT verified (assumptions; the live smoke script scripts/obscura-smoke.mjs is the check):
//   - Node 22's global WebSocket accepts an undici-specific second argument { headers } to send the
//     Authorization header. If the runtime ignores it, the CDP connection is refused (the smoke test fails).
//   - Target.attachToTarget supports { flatten: true } (sessionId on every message), as Puppeteer expects.
//   - Network.responseReceived is emitted for the main document with type "Document" and a numeric
//     response.status; if absent, status falls back to the navigation timing entry, then to 200.
//   - Whether Fetch.requestPaused is also raised for redirect hops. The sidecar re-checks the final
//     location.href host after navigation as a second guard.
//   - LP.getMarkdown parameters/result shape ({ markdown } or a string is accepted here).
//   - Network.getResponseBody on the robots.txt document returns { body, base64Encoded }.
//   - Whether Page.navigate resolves after load; readyState is polled briefly in addition.
// ---------------------------------------------------------------------------------------------

import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

const PORT = clampInt(process.env.SIDECAR_PORT, 1, 65535, 8787);
const MAX_CONCURRENCY = clampInt(process.env.SIDECAR_MAX_CONCURRENCY, 1, 4, 2);
const CDP_URL = process.env.OBSCURA_CDP_URL || "ws://obscura:9222";
const AUTH_TOKEN = process.env.OBSCURA_AUTH_TOKEN || "";
const CDP_TOKEN = process.env.OBSCURA_CDP_TOKEN || "";

const MAX_BODY_BYTES = 8 * 1024;
const MAX_TEXT_CHARS = 20000;
const MAX_TITLE_CHARS = 200;
const MAX_RETRY_AFTER_SEC = 6 * 60 * 60;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 10000;
const DEFAULT_TIMEOUT_MS = 6000;
const MAX_ALLOWED_HOSTS = 6;
const READY_POLL_MS = 100;
const READY_MAX_MS = 1500;

function clampInt(raw, min, max, dflt) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
}

// ----- counters (counts only) -----
const counters = { total: 0, ok: 0, unauthorized: 0, bad: 0, busy: 0, timeout: 0, failed: 0 };
function logCounts(extra) {
  console.log(
    `[obscura-sidecar] total=${counters.total} ok=${counters.ok} unauthorized=${counters.unauthorized} ` +
      `bad=${counters.bad} busy=${counters.busy} timeout=${counters.timeout} failed=${counters.failed}` +
      (extra ? ` ${extra}` : ""),
  );
}

// ----- auth -----
function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest();
}
/** Constant-time compare: hash both sides to equal length, then timingSafeEqual. */
function tokenMatches(presented) {
  if (!AUTH_TOKEN) return false;
  const a = sha256(typeof presented === "string" ? presented : "");
  const b = sha256(AUTH_TOKEN);
  return timingSafeEqual(a, b);
}
function bearerOf(req) {
  const h = req.headers["authorization"];
  if (typeof h !== "string") return "";
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1] : "";
}

// ----- request validation -----
class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function isIpLiteral(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[");
}
function validHostname(h) {
  return (
    typeof h === "string" &&
    h.length > 3 &&
    h.length <= 253 &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) &&
    !isIpLiteral(h) &&
    h !== "localhost" &&
    !h.endsWith(".localhost") &&
    !h.endsWith(".internal") &&
    !h.endsWith(".local")
  );
}
function wwwPair(host) {
  return host.startsWith("www.") ? [host, host.slice(4)] : [host, `www.${host}`];
}

function parseRenderBody(raw) {
  let b;
  try {
    b = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "bad-json");
  }
  if (b === null || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "bad-body");
  if (typeof b.url !== "string") throw new HttpError(400, "bad-url");
  let u;
  try {
    u = new URL(b.url);
  } catch {
    throw new HttpError(400, "bad-url");
  }
  if (u.protocol !== "https:" || u.username || u.password) throw new HttpError(400, "bad-url");
  const host = u.hostname.toLowerCase();
  if (!validHostname(host)) throw new HttpError(400, "bad-host");
  const kind = b.kind === "robots" ? "robots" : b.kind === "page" ? "page" : null;
  if (!kind) throw new HttpError(400, "bad-kind");
  const t = typeof b.timeoutMs === "number" && Number.isFinite(b.timeoutMs) ? Math.floor(b.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, t));
  const userAgent =
    typeof b.userAgent === "string" && b.userAgent.length > 0 && b.userAgent.length <= 300 && !/[\r\n\u0000-\u001f]/.test(b.userAgent)
      ? b.userAgent
      : "TripGenieBot/1.0";
  // Allowed navigation hosts: requested host, its www pair, plus valid hosts the app explicitly allowed.
  const allowed = new Set(wwwPair(host));
  if (Array.isArray(b.allowedHosts)) {
    for (const h of b.allowedHosts.slice(0, MAX_ALLOWED_HOSTS)) {
      const hl = typeof h === "string" ? h.toLowerCase() : "";
      if (validHostname(hl)) allowed.add(hl);
    }
  }
  // robots always targets the same host's /robots.txt, whatever path was sent.
  const target = kind === "robots" ? `https://${u.host}/robots.txt` : `${u.origin}${u.pathname}${u.search}`;
  return { url: target, host, kind, timeoutMs, userAgent, allowed };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(400, "too-large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new HttpError(400, "read-error")));
  });
}

// ----- minimal CDP client over the built-in WebSocket -----
class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
    this.closed = false;
    ws.addEventListener("message", (ev) => this.onMessage(ev.data));
    ws.addEventListener("close", () => this.failAll("closed"));
    ws.addEventListener("error", () => this.failAll("error"));
  }
  static open(url, token, timeoutMs) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        // { headers } is an undici extension supported by Node's global WebSocket (unverified at runtime, see header).
        ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
      } catch {
        reject(new HttpError(502, "cdp-connect"));
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new HttpError(504, "timeout"));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new HttpError(502, "cdp-connect"));
      });
    });
  }
  onMessage(data) {
    let m;
    try {
      m = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return;
    }
    if (m && typeof m.id === "number") {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new HttpError(502, "cdp-error"));
      else p.resolve(m.result ?? {});
    } else if (m && typeof m.method === "string") {
      for (const l of this.listeners.slice()) {
        try {
          l(m);
        } catch {
          /* listener errors never break the loop */
        }
      }
    }
  }
  failAll(code) {
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new HttpError(502, `cdp-${code}`));
      this.pending.delete(id);
    }
  }
  on(listener) {
    this.listeners.push(listener);
  }
  send(method, params, sessionId, timeoutMs) {
    if (this.closed) return Promise.reject(new HttpError(502, "cdp-closed"));
    const id = this.nextId++;
    const msg = { id, method, params: params ?? {} };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, "timeout"));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(msg));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HttpError(502, "cdp-send"));
      }
    });
  }
  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function hostOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}
function lowerHeader(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k];
  return undefined;
}
function parseRetryAfter(v) {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_RETRY_AFTER_SEC) : undefined;
}
function cap(s, max) {
  const chars = Array.from(typeof s === "string" ? s : "");
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
}

// ----- one render -----
async function render(job) {
  const deadline = Date.now() + job.timeoutMs;
  const left = () => deadline - Date.now();
  const step = () => {
    const l = left();
    if (l <= 0) throw new HttpError(504, "timeout");
    return l;
  };

  const conn = await CdpConnection.open(CDP_URL, CDP_TOKEN, step());
  let contextId;
  let targetId;
  let sessionId;
  try {
    let docStatus;
    let docRequestId;
    let docRetryAfter;
    let blockedNav = false;

    conn.on((m) => {
      if (m.sessionId && sessionId && m.sessionId !== sessionId) return;
      if (m.method === "Fetch.requestPaused" && m.params) {
        const p = m.params;
        const reqUrl = p.request && typeof p.request.url === "string" ? p.request.url : "";
        const h = hostOf(reqUrl);
        const okHost = h && job.allowed.has(h) && reqUrl.startsWith("https:");
        if (!okHost) blockedNav = true;
        const cmd = okHost ? "Fetch.continueRequest" : "Fetch.failRequest";
        const params = okHost ? { requestId: p.requestId } : { requestId: p.requestId, errorReason: "BlockedByClient" };
        conn.send(cmd, params, sessionId, 2000).catch(() => undefined);
      } else if (m.method === "Network.responseReceived" && m.params) {
        const p = m.params;
        if (p.type === "Document" && p.response && Number.isInteger(p.response.status)) {
          docStatus = p.response.status;
          docRequestId = p.requestId;
          docRetryAfter = parseRetryAfter(lowerHeader(p.response.headers, "retry-after"));
        }
      }
    });

    // Fresh browser context per request: no cookies or storage shared between requests.
    const ctx = await conn.send("Target.createBrowserContext", {}, undefined, step());
    contextId = ctx.browserContextId;
    const tgt = await conn.send(
      "Target.createTarget",
      contextId ? { url: "about:blank", browserContextId: contextId } : { url: "about:blank" },
      undefined,
      step(),
    );
    targetId = tgt.targetId;
    const att = await conn.send("Target.attachToTarget", { targetId, flatten: true }, undefined, step());
    sessionId = att.sessionId;
    if (!sessionId) throw new HttpError(502, "cdp-no-session");

    await conn.send("Page.enable", {}, sessionId, step());
    await conn.send("Network.enable", {}, sessionId, step());
    await conn.send("Network.setUserAgentOverride", { userAgent: job.userAgent }, sessionId, step());
    await conn.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] }, sessionId, step());

    const nav = await conn.send("Page.navigate", { url: job.url }, sessionId, step());
    if (blockedNav) throw new HttpError(502, "navigation-blocked");
    if (nav && typeof nav.errorText === "string" && nav.errorText) throw new HttpError(502, "navigation-failed");

    // Wait briefly for readyState complete (Page.navigate may already have resolved after load).
    const readyUntil = Math.min(deadline, Date.now() + READY_MAX_MS);
    for (;;) {
      const rs = await evalValue(conn, sessionId, "document.readyState", step());
      if (rs === "complete" || Date.now() >= readyUntil) break;
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    if (blockedNav) throw new HttpError(502, "navigation-blocked");

    const finalUrl = String((await evalValue(conn, sessionId, "location.href", step())) ?? "");
    // Second guard: the final location must be on an allowed https host.
    if (!finalUrl.startsWith("https:") || !job.allowed.has(hostOf(finalUrl))) throw new HttpError(502, "navigation-blocked");
    const title = String((await evalValue(conn, sessionId, "document.title", step())) ?? "");

    let text = "";
    let method = "obscura-text";
    if (job.kind === "robots" && docRequestId) {
      try {
        const rb = await conn.send("Network.getResponseBody", { requestId: docRequestId }, sessionId, step());
        if (rb && typeof rb.body === "string") {
          text = rb.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : rb.body;
        }
      } catch {
        text = "";
      }
    }
    if (!text) {
      text = String((await evalValue(conn, sessionId, "document.body ? document.body.innerText : ''", step())) ?? "");
    }
    if (!text.trim()) {
      try {
        const md = await conn.send("LP.getMarkdown", {}, sessionId, step());
        const mdText = typeof md === "string" ? md : typeof md?.markdown === "string" ? md.markdown : "";
        if (mdText.trim()) {
          text = mdText;
          method = "obscura-markdown";
        }
      } catch {
        /* keep empty text */
      }
    }

    if (docStatus === undefined) {
      const entry = await evalValue(
        conn,
        sessionId,
        "(function(){try{var e=performance.getEntriesByType('navigation')[0];return e&&e.responseStatus||0}catch(x){return 0}})()",
        step(),
      ).catch(() => 0);
      docStatus = Number.isInteger(entry) && entry >= 100 && entry <= 599 ? entry : 200;
    }

    const out = {
      finalUrl: finalUrl.split("#")[0],
      status: docStatus,
      title: cap(title, MAX_TITLE_CHARS),
      text: cap(text, MAX_TEXT_CHARS),
      method,
    };
    if (docRetryAfter !== undefined) out.retryAfterSec = docRetryAfter;
    return out;
  } finally {
    // Best-effort cleanup with short budgets; failures are ignored.
    try {
      if (targetId) await conn.send("Target.closeTarget", { targetId }, undefined, 1000);
    } catch {
      /* ignore */
    }
    try {
      if (contextId) await conn.send("Target.disposeBrowserContext", { browserContextId: contextId }, undefined, 1000);
    } catch {
      /* ignore */
    }
    conn.close();
  }
}

async function evalValue(conn, sessionId, expression, timeoutMs) {
  const r = await conn.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId, timeoutMs);
  if (r && r.exceptionDetails) throw new HttpError(502, "eval-failed");
  return r && r.result ? r.result.value : undefined;
}

// ----- HTTP server -----
let inFlight = 0;

function sendJson(res, status, body, extraHeaders) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

async function handleRender(req, res) {
  counters.total++;
  if (!tokenMatches(bearerOf(req))) {
    counters.unauthorized++;
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  if (inFlight >= MAX_CONCURRENCY) {
    counters.busy++;
    sendJson(res, 429, { error: "busy" }, { "Retry-After": "2" });
    return;
  }
  inFlight++;
  try {
    const job = parseRenderBody(await readBody(req));
    const page = await render(job);
    counters.ok++;
    sendJson(res, 200, page);
  } catch (e) {
    if (e instanceof HttpError) {
      if (e.status === 400) counters.bad++;
      else if (e.status === 504) counters.timeout++;
      else counters.failed++;
      sendJson(res, e.status, { error: e.code });
    } else {
      counters.failed++;
      sendJson(res, 502, { error: "failed" });
    }
  } finally {
    inFlight--;
    logCounts(`inFlight=${inFlight}`);
  }
}

if (AUTH_TOKEN.length < 32 || CDP_TOKEN.length < 32) {
  console.error("[obscura-sidecar] OBSCURA_AUTH_TOKEN and OBSCURA_CDP_TOKEN must each be at least 32 characters");
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const path = (req.url || "").split("?")[0];
  if (req.method === "GET" && path === "/healthz") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && path === "/v1/render") {
    handleRender(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 502, { error: "failed" });
    });
    return;
  }
  sendJson(res, 404, { error: "not-found" });
});
server.headersTimeout = 10000;
server.requestTimeout = 15000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[obscura-sidecar] listening port=${PORT} maxConcurrency=${MAX_CONCURRENCY}`);
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
