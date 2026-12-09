import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  MAX_TEXT_CHARS,
  MAX_TITLE_CHARS,
  isBlockPage,
  obscuraRender,
  parseRenderResponse,
  type ObscuraClientConfig,
  type ObscuraFetch,
  type ObscuraRenderRequest,
} from "@/lib/providers/obscura";

const REQ: ObscuraRenderRequest = {
  url: "https://example.org/visit",
  allowedHosts: ["example.org"],
  timeoutMs: 5000,
  userAgent: "TripGenieBot/1.0 (+https://example.com/bot)",
  kind: "page",
};
const CONFIG: ObscuraClientConfig = {
  baseUrl: "https://search.example.com/obscura",
  token: "t".repeat(40),
  header: { name: "X-TripGenie-Obscura-Key", value: "secret-header-value" },
};

function okBody(over: Record<string, unknown> = {}) {
  return {
    finalUrl: "https://example.org/visit",
    status: 200,
    title: "Visit",
    text: "Adult Rs 500",
    method: "obscura-text",
    ...over,
  };
}

function fakeFetch(status: number, body: unknown, ok?: boolean): ObscuraFetch {
  return async () => ({ ok: ok ?? (status >= 200 && status < 300), status, json: async () => body });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Feature: obscura-browser-extraction, Property 22: Response parsing", () => {
  it("parseRenderResponse returns null or a bounded https page for any JSON value", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const p = parseRenderResponse(v);
        if (p === null) return true;
        return (
          Array.from(p.text).length <= MAX_TEXT_CHARS &&
          Array.from(p.title).length <= MAX_TITLE_CHARS &&
          p.finalUrl.startsWith("https://")
        );
      }),
      { numRuns: 200 },
    );
  });

  it("bounds oversize text and title and strips the fragment for structured responses", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX_TEXT_CHARS * 2 }),
        fc.integer({ min: 0, max: MAX_TITLE_CHARS * 3 }),
        fc.constantFrom("obscura-text", "obscura-markdown", "obscura-eval"),
        fc.integer({ min: 100, max: 599 }),
        fc.oneof(fc.constant(undefined), fc.double({ noNaN: true, min: -10, max: 1e9 })),
        (textLen, titleLen, method, status, retry) => {
          const p = parseRenderResponse({
            finalUrl: "https://example.org/a?b=1#frag",
            status,
            title: "T".repeat(titleLen),
            text: "x".repeat(textLen),
            method,
            retryAfterSec: retry,
          });
          expect(p).not.toBeNull();
          if (!p) return;
          expect(Array.from(p.text).length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
          expect(Array.from(p.title).length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
          expect(p.finalUrl.startsWith("https://")).toBe(true);
          expect(p.finalUrl.includes("#")).toBe(false);
          if (p.retryAfterSec !== undefined) {
            expect(p.retryAfterSec).toBeGreaterThan(0);
            expect(p.retryAfterSec).toBeLessThanOrEqual(6 * 60 * 60);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects non-https, credentialed and missing final URLs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "http://example.org/",
          "https://user:pw@example.org/",
          "ftp://example.org/",
          "not a url",
          "",
          "   ",
        ),
        (finalUrl) => {
          expect(parseRenderResponse(okBody({ finalUrl }))).toBeNull();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("removes control and zero-width characters", () => {
    const p = parseRenderResponse(okBody({ text: "a\u0000b\u200Bc\u0007d", title: "x\u200By" }));
    expect(p?.text).toBe("abcd");
    expect(p?.title).toBe("xy");
  });

  it("isBlockPage is true for statuses 401, 403 and 429 regardless of content", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(401, 403, 429),
        fc.string({ maxLength: 50 }),
        fc.string({ maxLength: 200 }),
        (status, title, text) => {
          expect(isBlockPage(status, title, text)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("isBlockPage detects challenge text only inside the first 2000 characters", () => {
    expect(isBlockPage(200, "Attention Required", "")).toBe(true);
    expect(isBlockPage(200, "Ok", "Please verify you are human")).toBe(true);
    expect(isBlockPage(200, "Ok", "a".repeat(2000) + " captcha")).toBe(false);
    expect(isBlockPage(200, "Ok", "plain ticket prices")).toBe(false);
  });
});

describe("obscuraRender outcome mapping (examples)", () => {
  it("maps a good response to ok", async () => {
    const out = await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(200, okBody()) });
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(out.page.text).toBe("Adult Rs 500");
  });

  it("maps HTTP 403 to blocked", async () => {
    const out = await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(403, {}) });
    expect(out).toEqual({ kind: "blocked" });
  });

  it("maps a page status of 404 to not-found", async () => {
    const out = await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(200, okBody({ status: 404 })) });
    expect(out).toEqual({ kind: "not-found" });
  });

  it("maps a challenge page to blocked and keeps a capped Retry-After", async () => {
    const out = await obscuraRender(REQ, CONFIG, {
      fetchImpl: fakeFetch(200, okBody({ title: "Access Denied", retryAfterSec: 999999 })),
    });
    expect(out).toEqual({ kind: "blocked", retryAfterSec: 6 * 60 * 60 });
  });

  it("maps 3xx from the sidecar to failed", async () => {
    const out = await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(302, {}, false) });
    expect(out).toEqual({ kind: "failed" });
  });

  it("maps 500, a bad body, a throwing fetch and a page status 500 to failed", async () => {
    expect(await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(500, {}) })).toEqual({ kind: "failed" });
    expect(await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(200, [1, 2]) })).toEqual({ kind: "failed" });
    const thrower: ObscuraFetch = async () => {
      throw new Error("https://secret.example.org/leak");
    };
    const out = await obscuraRender(REQ, CONFIG, { fetchImpl: thrower });
    expect(out).toEqual({ kind: "failed" });
    expect(JSON.stringify(out)).not.toContain("secret.example.org");
    expect(
      await obscuraRender(REQ, CONFIG, { fetchImpl: fakeFetch(200, okBody({ status: 500 })) }),
    ).toEqual({ kind: "failed" });
  });

  it("returns failed for a non-https base URL or empty token without calling fetch", async () => {
    const spy = vi.fn(fakeFetch(200, okBody()));
    expect(await obscuraRender(REQ, { ...CONFIG, baseUrl: "http://x.example.com" }, { fetchImpl: spy })).toEqual({
      kind: "failed",
    });
    expect(await obscuraRender(REQ, { ...CONFIG, token: "" }, { fetchImpl: spy })).toEqual({ kind: "failed" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns failed when the external signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const spy = vi.fn(fakeFetch(200, okBody()));
    expect(await obscuraRender(REQ, CONFIG, { fetchImpl: spy, signal: ac.signal })).toEqual({ kind: "failed" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("maps a never-resolving fetch to timeout on a fake timer", async () => {
    vi.useFakeTimers();
    const never: ObscuraFetch = () => new Promise(() => undefined);
    const p = obscuraRender({ ...REQ, timeoutMs: 2000 }, CONFIG, { fetchImpl: never });
    await vi.advanceTimersByTimeAsync(3001);
    await expect(p).resolves.toEqual({ kind: "timeout" });
  });
});

describe("obscuraRender request shape (examples)", () => {
  it("sends the Bearer token and the secret header, a manual-redirect POST to /v1/render", async () => {
    let seenUrl = "";
    let seenInit: Parameters<ObscuraFetch>[1];
    const f: ObscuraFetch = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return { ok: true, status: 200, json: async () => okBody() };
    };
    await obscuraRender(REQ, CONFIG, { fetchImpl: f });
    expect(seenUrl).toBe("https://search.example.com/obscura/v1/render");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("manual");
    const h = seenInit?.headers ?? {};
    expect(h.Authorization).toBe(`Bearer ${CONFIG.token}`);
    expect(h["X-TripGenie-Obscura-Key"]).toBe("secret-header-value");
    expect(Object.keys(h).sort()).toEqual(
      ["Accept", "Authorization", "Content-Type", "X-TripGenie-Obscura-Key"].sort(),
    );
    const body = JSON.parse(seenInit?.body ?? "{}");
    expect(body).toEqual({
      url: REQ.url,
      allowedHosts: REQ.allowedHosts,
      timeoutMs: REQ.timeoutMs,
      userAgent: REQ.userAgent,
      kind: "page",
    });
    expect(seenInit?.body).not.toContain(CONFIG.token);
  });

  it("omits the secret header when none is configured", async () => {
    let headers: Record<string, string> = {};
    const f: ObscuraFetch = async (_u, init) => {
      headers = init?.headers ?? {};
      return { ok: true, status: 200, json: async () => okBody() };
    };
    await obscuraRender(REQ, { ...CONFIG, header: null }, { fetchImpl: f });
    expect(Object.keys(headers).sort()).toEqual(["Accept", "Authorization", "Content-Type"]);
  });
});

describe("obscuraRender never throws (property)", () => {
  it("resolves to a valid outcome for arbitrary responses", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 700 }), fc.jsonValue(), async (status, body) => {
        const out = await obscuraRender(REQ, CONFIG, {
          fetchImpl: fakeFetch(status, body, status >= 200 && status < 300),
        });
        expect(["ok", "blocked", "not-found", "timeout", "failed"]).toContain(out.kind);
        if (out.kind === "ok") {
          expect(Array.from(out.page.text).length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
        }
      }),
      { numRuns: 100 },
    );
  });
});
