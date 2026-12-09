/**
 * Access policy for Obscura page opens: URL normalisation, domain denylist, robots.txt rules,
 * per-host rate gate with block back-off, and a global concurrency semaphore.
 * Pure apart from the two small stateful classes, which take an injected clock / cap.
 * Server-side only.
 */
import { safeHttpsUrl } from "../providers/serpapi-core";

/** Aggregators and online travel agencies that are never opened (Req 4.4). */
export const DEFAULT_DENYLIST: readonly string[] = [
  "google.com/travel",
  "skyscanner",
  "makemytrip",
  "booking.com",
  "expedia",
  "agoda",
  "kayak",
  "goibibo",
  "cleartrip",
  "tripadvisor",
];

/** Upper bound for any back-off: 6 hours. */
export const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const MAX_RETRY_AFTER_SEC = 21600;

/**
 * Scheme + host + path. No query, no fragment, no credentials. Null unless the input is an
 * absolute https URL.
 */
export function normalizeUrl(u: string): string | null {
  const href = safeHttpsUrl(u);
  if (!href) return null;
  try {
    const p = new URL(href);
    if (p.username || p.password) return null;
    return `https://${p.host.toLowerCase()}${p.pathname}`;
  } catch {
    return null;
  }
}

function splitHostPath(v: string): { host: string; path: string } {
  const s = v.trim().toLowerCase().replace(/^https?:\/\//, "");
  const i = s.indexOf("/");
  const host = (i === -1 ? s : s.slice(0, i)).replace(/:\d+$/, "").replace(/\.$/, "");
  const path = i === -1 ? "" : s.slice(i);
  return { host, path };
}

/**
 * True when `host` (optionally followed by a path, e.g. "www.google.com/travel/flights") matches an
 * entry. A dotted entry matches the host itself or any subdomain. An entry without a dot (e.g.
 * "skyscanner") matches any host that has it as a whole label. An entry with a path also needs the
 * path prefix to match.
 */
export function hostMatchesDenylist(host: string, extra: readonly string[] = []): boolean {
  if (typeof host !== "string" || !host.trim()) return false;
  const { host: h, path } = splitHostPath(host);
  if (!h) return false;
  const entries = [...DEFAULT_DENYLIST, ...extra];
  for (const raw of entries) {
    if (typeof raw !== "string") continue;
    const e = splitHostPath(raw);
    if (!e.host) continue;
    let hostHit: boolean;
    if (e.host.includes(".")) {
      hostHit = h === e.host || h.endsWith("." + e.host);
    } else {
      hostHit = h.split(".").includes(e.host);
    }
    if (!hostHit) continue;
    if (!e.path) return true;
    if (path === e.path || path.startsWith(e.path + "/") || path.startsWith(e.path + "?")) return true;
  }
  return false;
}

/**
 * Returns the https URL (fragment removed) when it is an absolute https URL without credentials
 * and its host and path are not on the denylist; otherwise null.
 */
export function isAllowedCandidate(url: unknown, extra: readonly string[] = []): string | null {
  const href = safeHttpsUrl(url);
  if (!href) return null;
  try {
    const p = new URL(href);
    if (p.username || p.password) return null;
    if (hostMatchesDenylist(p.hostname.toLowerCase() + p.pathname, extra)) return null;
    p.hash = "";
    return p.href;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- *
 * robots.txt
 * ------------------------------------------------------------------------- */

export interface RobotsRule {
  allow: boolean;
  pattern: string;
}
export interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}
export interface RobotsRules {
  groups: RobotsGroup[];
}

/** Parse robots.txt text. Pure, never throws. */
export function parseRobots(text: string): RobotsRules {
  const groups: RobotsGroup[] = [];
  try {
    const lines = String(text ?? "").slice(0, 500_000).split(/\r?\n/);
    let current: RobotsGroup | null = null;
    let lastWasAgent = false;
    for (const line of lines) {
      const clean = line.replace(/#.*$/, "").trim();
      if (!clean) continue;
      const idx = clean.indexOf(":");
      if (idx === -1) continue;
      const field = clean.slice(0, idx).trim().toLowerCase();
      const value = clean.slice(idx + 1).trim();
      if (field === "user-agent") {
        if (!current || !lastWasAgent) {
          current = { agents: [], rules: [] };
          groups.push(current);
        }
        current.agents.push(value.toLowerCase());
        lastWasAgent = true;
      } else if (field === "allow" || field === "disallow") {
        lastWasAgent = false;
        if (!current) continue;
        current.rules.push({ allow: field === "allow", pattern: value });
      } else {
        lastWasAgent = false;
      }
    }
  } catch {
    /* fall through with whatever was parsed */
  }
  return { groups };
}

function patternMatchLength(pattern: string, path: string): number {
  // Returns the pattern length when it matches the path prefix, otherwise -1. Supports * and $.
  if (pattern === "") return -1;
  let anchored = false;
  let p = pattern;
  if (p.endsWith("$")) {
    anchored = true;
    p = p.slice(0, -1);
  }
  const re = new RegExp(
    "^" + p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (anchored ? "$" : ""),
  );
  return re.test(path) ? pattern.length : -1;
}

/**
 * Whether `path` (with optional query) may be fetched by `agentToken` (e.g. "TripGenieBot").
 * The most specific user-agent group wins, then "*". Longest matching rule wins; Allow wins ties.
 * No matching group means allowed.
 */
export function robotsAllows(rules: RobotsRules, path: string, agentToken: string): boolean {
  try {
    const token = String(agentToken ?? "").toLowerCase();
    const p = typeof path === "string" && path.startsWith("/") ? path : "/" + String(path ?? "");
    let best: RobotsGroup[] = [];
    let bestLen = -1;
    for (const g of rules.groups) {
      for (const a of g.agents) {
        if (a === "*" || !a || !token.includes(a)) continue;
        if (a.length > bestLen) {
          bestLen = a.length;
          best = [g];
        } else if (a.length === bestLen) best.push(g);
      }
    }
    if (best.length === 0) best = rules.groups.filter((g) => g.agents.includes("*"));
    if (best.length === 0) return true;
    let matchLen = -1;
    let allowed = true;
    for (const g of best) {
      for (const r of g.rules) {
        const len = patternMatchLength(r.pattern, p);
        if (len < 0) continue;
        if (len > matchLen || (len === matchLen && r.allow)) {
          matchLen = len;
          allowed = r.allow;
        }
      }
    }
    return allowed;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------- *
 * Per-host gate
 * ------------------------------------------------------------------------- */

export interface HostGateOptions {
  /** Minimum time between two opens of the same host. */
  intervalMs: number;
  /** Back-off after a Block_Page. Capped at 6 hours. */
  blockTtlMs: number;
}

/**
 * Per-host interval, block marker and Retry-After window, driven by the caller's clock
 * (milliseconds passed in; the class never reads the real clock).
 */
export class HostGate {
  private readonly intervalMs: number;
  private readonly blockTtlMs: number;
  private readonly lastOpen = new Map<string, number>();
  private readonly blockedUntil = new Map<string, number>();

  constructor(opts: HostGateOptions) {
    this.intervalMs = Math.max(0, opts.intervalMs);
    this.blockTtlMs = Math.min(Math.max(0, opts.blockTtlMs), MAX_BACKOFF_MS);
  }

  private key(host: string): string {
    return String(host).trim().toLowerCase();
  }

  /** False while the host is inside its interval, blocked, or in a Retry-After window. */
  canOpen(host: string, nowMs: number): boolean {
    const k = this.key(host);
    if (this.isBlocked(k, nowMs)) return false;
    const last = this.lastOpen.get(k);
    return last === undefined || nowMs - last >= this.intervalMs;
  }

  /** Record that a page of the host was opened at `nowMs`. */
  recordOpen(host: string, nowMs: number): void {
    this.lastOpen.set(this.key(host), nowMs);
  }

  isBlocked(host: string, nowMs: number): boolean {
    const k = this.key(host);
    const until = this.blockedUntil.get(k);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.blockedUntil.delete(k);
      return false;
    }
    return true;
  }

  /** Back-off = larger of block TTL and min(Retry-After, 6 h); never above 6 h. Returns the back-off in ms. */
  markBlocked(host: string, nowMs: number, retryAfterSec?: number): number {
    const ra =
      typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec, MAX_RETRY_AFTER_SEC) * 1000
        : 0;
    const backoff = Math.min(Math.max(this.blockTtlMs, ra), MAX_BACKOFF_MS);
    if (backoff <= 0) return 0;
    const k = this.key(host);
    const until = nowMs + backoff;
    const prev = this.blockedUntil.get(k);
    if (prev === undefined || until > prev) this.blockedUntil.set(k, until);
    return backoff;
  }
}

/* ------------------------------------------------------------------------- *
 * Global concurrency
 * ------------------------------------------------------------------------- */

/** Counting semaphore. `acquire()` resolves with an idempotent release function. */
export class Semaphore {
  private readonly cap: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(cap: number) {
    this.cap = Math.max(1, Math.floor(Number.isFinite(cap) ? cap : 1));
  }

  get inFlight(): number {
    return this.active;
  }

  acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        this.active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.active--;
          const next = this.waiters.shift();
          if (next) next();
        });
      };
      if (this.active < this.cap) grant();
      else this.waiters.push(grant);
    });
  }
}
