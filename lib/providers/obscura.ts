/**
 * Obscura sidecar client (SERVER-ONLY, pure adapter). One POST per page to the
 * authenticated HTTP sidecar. Never throws, never logs, and never reads an
 * error object into a result (an undici error message can contain the URL).
 * Do not import from a "use client" module.
 *
 * Requirements: 4.8, 4.9, 8.7, 11.2, 11.7, 12.1, 16.1, 16.5.
 */

import type { ObscuraMethod } from "@/lib/obscura/types";

export const MAX_TEXT_CHARS = 20000;
export const MAX_TITLE_CHARS = 200;
const MAX_RETRY_AFTER_SEC = 6 * 60 * 60;
const BLOCK_SCAN_CHARS = 2000;
/** Slack beyond the per-page budget for the sidecar to answer. */
const TIMEOUT_SLACK_MS = 1000;

const METHODS: readonly ObscuraMethod[] = ["obscura-text", "obscura-markdown", "obscura-eval"];

export interface ObscuraRenderRequest {
  /** Absolute https URL, already policy-checked. */
  url: string;
  /** Hosts the page may navigate to (requested host plus allowed redirect hosts). */
  allowedHosts: string[];
  /** Per-page timeout. */
  timeoutMs: number;
  userAgent: string;
  kind: "page" | "robots";
}

export interface ObscuraPage {
  /** https, no credentials, no fragment. */
  finalUrl: string;
  status: number;
  /** At most 200 characters. */
  title: string;
  /** At most 20000 characters. */
  text: string;
  method: ObscuraMethod;
  retryAfterSec?: number;
}

export type ObscuraOutcome =
  | { kind: "ok"; page: ObscuraPage }
  | { kind: "blocked"; retryAfterSec?: number }
  | { kind: "not-found" }
  | { kind: "timeout" }
  | { kind: "failed" };

export type ObscuraFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: "manual";
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface ObscuraClientConfig {
  /** Already validated https base URL (see `obscuraBaseUrl()`). */
  baseUrl: string;
  token: string;
  header: { name: string; value: string } | null;
}

export interface ObscuraRenderOptions {
  fetchImpl?: ObscuraFetch;
  /** Lets the service cancel at the overall budget. */
  signal?: AbortSignal;
}

const CHALLENGE_PATTERN =
  /captcha|verify you are human|access denied|unusual traffic|attention required|checking your browser/i;

/** Pure: true for 401, 403, 429, or a challenge page (title or first 2000 chars of text). */
export function isBlockPage(status: number, title: string, text: string): boolean {
  if (status === 401 || status === 403 || status === 429) return true;
  const t = typeof title === "string" ? title : "";
  const body = typeof text === "string" ? text.slice(0, BLOCK_SCAN_CHARS) : "";
  return CHALLENGE_PATTERN.test(t) || CHALLENGE_PATTERN.test(body);
}

function truncate(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join("");
}

/** Removes control and zero-width characters (the service sanitises further). */
function stripUnsafe(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\uFEFF]/g, "");
}

function cleanFinalUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function parseRetryAfter(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  const whole = Math.floor(v);
  return whole >= 1 ? Math.min(whole, MAX_RETRY_AFTER_SEC) : undefined;
}

/** Pure: returns a bounded page, or null when the body is not a usable render response. */
export function parseRenderResponse(body: unknown): ObscuraPage | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const r = body as Record<string, unknown>;
  const finalUrl = cleanFinalUrl(r.finalUrl);
  if (!finalUrl) return null;
  const status = r.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return null;
  if (typeof r.text !== "string") return null;
  const title = typeof r.title === "string" ? r.title : "";
  const method = METHODS.find((m) => m === r.method);
  if (!method) return null;
  const page: ObscuraPage = {
    finalUrl,
    status,
    title: truncate(stripUnsafe(title).trim(), MAX_TITLE_CHARS),
    text: truncate(stripUnsafe(r.text), MAX_TEXT_CHARS),
    method,
  };
  const retry = parseRetryAfter(r.retryAfterSec);
  if (retry !== undefined) page.retryAfterSec = retry;
  return page;
}

function isHttpsBase(baseUrl: unknown): baseUrl is string {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  try {
    const u = new URL(baseUrl);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}

function renderUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.origin}${path}/v1/render`;
}

/** Never throws. */
export async function obscuraRender(
  req: ObscuraRenderRequest,
  config: ObscuraClientConfig,
  opts: ObscuraRenderOptions = {},
): Promise<ObscuraOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  try {
    if (!config || !isHttpsBase(config.baseUrl) || typeof config.token !== "string" || !config.token) {
      return { kind: "failed" };
    }
    if (!req || typeof req.url !== "string" || !Array.isArray(req.allowedHosts)) return { kind: "failed" };
    const fetchImpl: ObscuraFetch =
      opts.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as ReturnType<ObscuraFetch>);
    const timeoutMs =
      typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? req.timeoutMs + TIMEOUT_SLACK_MS : 10000;

    const controller = new AbortController();
    const external = opts.signal;
    if (external) {
      if (external.aborted) return { kind: "failed" };
      onExternalAbort = () => controller.abort();
      external.addEventListener("abort", onExternalAbort, { once: true });
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${config.token}`,
    };
    if (config.header) headers[config.header.name] = config.header.value;

    const body = JSON.stringify({
      url: req.url,
      allowedHosts: req.allowedHosts,
      timeoutMs: req.timeoutMs,
      userAgent: req.userAgent,
      kind: req.kind,
    });
    const target = renderUrl(config.baseUrl);

    // Race against the timer too, so a transport that ignores the abort signal still ends.
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, timeoutMs);
    });

    const work = (async (): Promise<ObscuraOutcome> => {
      const res = await fetchImpl(target, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
        redirect: "manual",
      });
      const status = res.status;
      if (status >= 300 && status < 400) return { kind: "failed" };
      if (status === 401 || status === 403 || status === 429) return { kind: "blocked" };
      if (!res.ok || status < 200 || status >= 300) return { kind: "failed" };
      const page = parseRenderResponse(await res.json());
      if (!page) return { kind: "failed" };
      if (page.status === 404 || page.status === 410) return { kind: "not-found" };
      if (isBlockPage(page.status, page.title, page.text)) {
        return page.retryAfterSec !== undefined
          ? { kind: "blocked", retryAfterSec: page.retryAfterSec }
          : { kind: "blocked" };
      }
      if (page.status >= 400) return { kind: "failed" };
      if (page.status >= 300) return { kind: "failed" };
      return { kind: "ok", page };
    })();
    // Avoid an unhandled rejection if the timer wins the race.
    work.catch(() => undefined);

    const winner = await Promise.race([work, timedOut]);
    return winner === "timeout" ? { kind: "timeout" } : winner;
  } catch {
    // Never read the error: it may contain the request URL.
    return { kind: "failed" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onExternalAbort && opts.signal) opts.signal.removeEventListener("abort", onExternalAbort);
  }
}
