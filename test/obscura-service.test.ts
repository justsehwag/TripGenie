import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  MAX_PAGES_PER_CALL,
  MAX_URLS_PER_STOP,
  createExtractionService,
  formatHealthLine,
  type ExtractionStopInput,
} from "@/lib/obscura/service";
import { ExtractionCache } from "@/lib/obscura/cache";
import { DEFAULT_DENYLIST, HostGate, Semaphore, isAllowedCandidate, normalizeUrl } from "@/lib/obscura/policy";
import { PRICE_MAX_INR } from "@/lib/price-limits";
import { isValidWebFields } from "@/lib/web-price-sources";
import { MIN_STEP_MS } from "@/lib/itinerary/constants";
import type { ObscuraRuntimeConfig } from "@/lib/config";
import type { ObscuraOutcome, ObscuraRenderRequest, ObscuraPage } from "@/lib/providers/obscura";
import type { EvidenceSet } from "@/lib/web-pricing/evidence";

const RUNS = { numRuns: 50 };
const T0 = Date.UTC(2025, 5, 1, 10, 0, 0);
const PRICE_TEXT = "Fort Palace entry ticket. Adult ₹500 per person. Children under 5 free.";

function cfg(over: Partial<ObscuraRuntimeConfig> = {}): ObscuraRuntimeConfig {
  return {
    baseUrl: "https://sidecar.invalid",
    token: "tok",
    header: null,
    contact: "https://contact.invalid/about",
    denylistExtra: [],
    domainIntervalMs: 0,
    maxConcurrency: 2,
    pageTimeoutMs: 4000,
    maxBudgetMs: 60_000,
    cacheTtlMs: 3_600_000,
    blockTtlMs: 900_000,
    ...over,
  };
}

function evidence(key: string, urls: string[], name = "Fort Palace"): EvidenceSet {
  return {
    key,
    kind: "entry-fee",
    checkedAtMs: T0,
    snippets: urls.map((url) => {
      let host = "";
      try {
        host = new URL(url).hostname;
      } catch {
        host = "";
      }
      return { title: name, text: `${name} tickets`, url, host };
    }),
  };
}

function stop(id: string, urls: string[], over: Partial<ExtractionStopInput> = {}): ExtractionStopInput {
  return {
    placeId: id,
    name: "Fort Palace",
    primaryType: "tourist_attraction",
    needPrice: true,
    needHours: false,
    evidence: evidence(id, urls),
    costClass: "paid-sight",
    budget: "mid",
    tier: "metro",
    ...over,
  };
}

function okPage(url: string, text = PRICE_TEXT, title = "Fort Palace tickets"): ObscuraPage {
  return { finalUrl: url, status: 200, title, text, method: "obscura-text" };
}

type Behave = (req: ObscuraRenderRequest) => Promise<ObscuraOutcome> | ObscuraOutcome;

function harness(behave: Behave, config = cfg(), clock = { t: T0 }) {
  const calls: ObscuraRenderRequest[] = [];
  const lines: string[] = [];
  let inflight = 0;
  let maxInflight = 0;
  const client = async (req: ObscuraRenderRequest) => {
    calls.push(req);
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      return await behave(req);
    } finally {
      inflight--;
    }
  };
  const service = createExtractionService({
    client: client as never,
    config,
    now: () => clock.t,
    logger: (l) => lines.push(l),
  });
  return {
    service,
    calls,
    lines,
    clock,
    pages: () => calls.filter((c) => c.kind === "page"),
    maxInflight: () => maxInflight,
  };
}

const notFoundRobots = (req: ObscuraRenderRequest): ObscuraOutcome | null =>
  req.kind === "robots" ? { kind: "not-found" } : null;

const okBehave: Behave = (req) => notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url) };

const hostLabel = fc.stringMatching(/^[a-z]{4,10}$/);
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("Feature: obscura-browser-extraction, Property 3: Only candidate https URLs are opened", () => {
  const urlArb = fc.oneof(
    hostLabel.map((h) => `https://${h}.org/visit`),
    hostLabel.map((h) => `https://www.${h}.com/tickets?x=1`),
    hostLabel.map((h) => `http://${h}.org/visit`),
    fc.constantFrom(
      "https://www.skyscanner.net/a",
      "https://www.booking.com/hotel/x",
      "https://www.tripadvisor.in/Attraction",
      "ftp://files.example.org/x",
      "not a url",
      "",
      "https://user:pw@creds.example.org/x",
    ),
  );

  it("every page request is an https URL from the snippets that passes the denylist", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(urlArb, { minLength: 0, maxLength: 6 }),
        fc.array(hostLabel, { maxLength: 2 }),
        async (urls, extra) => {
          const h = harness(okBehave, cfg({ denylistExtra: extra }));
          await h.service.extractForStops([stop("p1", urls)], { budgetMs: 5000 });
          const allowed = new Set(urls.map((u) => normalizeUrl(u)).filter((u): u is string => !!u));
          for (const c of h.pages()) {
            expect(c.url.startsWith("https://")).toBe(true);
            expect(allowed.has(normalizeUrl(c.url) as string)).toBe(true);
            expect(isAllowedCandidate(c.url, extra)).not.toBeNull();
            const host = new URL(c.url).hostname;
            for (const d of DEFAULT_DENYLIST.filter((d) => !d.includes("/"))) expect(host.includes(d)).toBe(false);
          }
        },
      ),
      RUNS,
    );
  });

  it("isAllowedCandidate is null for any string that is not an absolute https URL", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 60 }).filter((s) => !/^\s*https:\/\//i.test(s)),
        (s) => {
          expect(isAllowedCandidate(s)).toBeNull();
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("Feature: obscura-browser-extraction, Property 4: at most 6 pages per call", () => {
  it("makes at most MAX_PAGES_PER_CALL page requests and MAX_URLS_PER_STOP per stop for any stop list", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 14 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }), async (n, nUrls, conc) => {
        // The page never yields a price, so every stop tries all of its candidate URLs.
        const h = harness((req) => notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url, "nothing useful here") }, cfg({ maxConcurrency: conc }));
        const stops = Array.from({ length: n }, (_, i) =>
          stop(`p${i}`, Array.from({ length: nUrls }, (_, j) => `https://s${i}x${j}.example.org/visit`)),
        );
        await h.service.extractForStops(stops, { budgetMs: 20_000 });
        expect(h.pages().length).toBeLessThanOrEqual(MAX_PAGES_PER_CALL);
        for (let i = 0; i < n; i++) {
          const forStop = h.pages().filter((c) => c.url.includes(`//s${i}x`));
          expect(forStop.length).toBeLessThanOrEqual(MAX_URLS_PER_STOP);
        }
      }),
      RUNS,
    );
  });
});

describe("Feature: obscura-browser-extraction, Property 8: concurrency and block back-off", () => {
  it("never has more page or robots requests in flight than the configured cap", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 2, max: 8 }), async (cap, n) => {
        const h = harness(async (req) => {
          await delay(2);
          return notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url) };
        }, cfg({ maxConcurrency: cap }));
        const stops = Array.from({ length: n }, (_, i) => stop(`p${i}`, [`https://c${i}.example.org/v`]));
        await h.service.extractForStops(stops, { budgetMs: 20_000 });
        expect(h.maxInflight()).toBeLessThanOrEqual(cap);
      }),
      { numRuns: 20 },
    );
  });

  it("after a blocked outcome no further page request goes to that host in the same call", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 5 }),
        fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: undefined }),
        async (n, retryAfterSec) => {
          const h = harness(
            (req) => notFoundRobots(req) ?? { kind: "blocked", retryAfterSec },
            cfg({ maxConcurrency: 1 }),
          );
          const stops = Array.from({ length: n }, (_, i) => stop(`p${i}`, [`https://blocked.example.org/page${i}`]));
          const out = await h.service.extractForStops(stops, { budgetMs: 20_000 });
          expect(h.pages().length).toBe(1);
          expect(out.size).toBe(0);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("a blocked host does not stop other hosts", async () => {
    const h = harness(
      (req) => notFoundRobots(req) ?? (req.url.includes("bad.") ? { kind: "blocked" } : { kind: "ok", page: okPage(req.url) }),
      cfg({ maxConcurrency: 1 }),
    );
    const out = await h.service.extractForStops(
      [stop("a", ["https://bad.example.org/x"]), stop("b", ["https://good.example.org/x"])],
      { budgetMs: 10_000 },
    );
    expect(out.has("a")).toBe(false);
    expect(out.get("b")?.[0]?.price?.inr).toBe(500);
  });
});

describe("Feature: obscura-browser-extraction, Property 9: Redirect policy", () => {
  it("returns no value when the final URL fails the access policy or leaves the host", async () => {
    const finals = fc.constantFrom(
      "https://www.skyscanner.net/fort-palace",
      "https://www.booking.com/fort-palace",
      "http://start.example.org/visit",
      "https://elsewhere.example.net/visit",
      "https://user:pw@start.example.org/visit",
    );
    await fc.assert(
      fc.asyncProperty(finals, fc.boolean(), async (finalUrl, needHours) => {
        const h = harness((req) =>
          notFoundRobots(req) ?? {
            kind: "ok",
            page: okPage(finalUrl, `${PRICE_TEXT} Open daily 09:00-17:00.`),
          },
        );
        const out = await h.service.extractForStops(
          [stop("p1", ["https://start.example.org/visit"], { needHours })],
          { budgetMs: 10_000 },
        );
        expect(out.has("p1")).toBe(false);
      }),
      { numRuns: 25 },
    );
  });

  it("example: a same-host final URL is accepted", async () => {
    const h = harness(okBehave);
    const out = await h.service.extractForStops([stop("p1", ["https://start.example.org/visit"])], { budgetMs: 10_000 });
    expect(out.get("p1")?.length).toBe(1);
  });
});

describe("Feature: obscura-browser-extraction, Property 10: Accepted price validity", () => {
  const frag = fc.constantFrom(
    "Adult ₹500", "Entry fee Rs. 120", "Tickets: INR 75 per person", "Free entry", "₹99999999", "Rs 0",
    "Foreigners ₹1,250", "Admission is free", "Price: ₹ 40 - 80", "$25", "10% off", "Open 9am-5pm",
    "Fort Palace", "tickets", "₹ 1,00,00,000", "Rs. 3500 per person", "lorem ipsum",
  );

  it("every returned price is bounded, host-consistent, has a clean URL and the injected clock time", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(frag, { maxLength: 12 }),
        fc.constantFrom("https://www.example.org/visit", "https://www.example.org/visit#tickets", "https://a.example.in/p?x=1"),
        fc.integer({ min: 0, max: 5_000_000 }),
        async (frags, url, dt) => {
          const clock = { t: T0 + dt };
          const h = harness((req) => notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url, frags.join(" "), "Fort Palace tickets") }, cfg(), clock);
          const out = await h.service.extractForStops([stop("p1", [url])], { budgetMs: 10_000 });
          for (const r of out.get("p1") ?? []) {
            if (!r.price) continue;
            expect(r.price.inr).toBeGreaterThanOrEqual(0);
            expect(r.price.inr).toBeLessThanOrEqual(PRICE_MAX_INR);
            const u = new URL(r.sourceUrl);
            expect(u.protocol).toBe("https:");
            expect(u.username).toBe("");
            expect(u.password).toBe("");
            expect(u.hash).toBe("");
            expect(r.sourceHost).toBe(u.hostname);
            expect(isValidWebFields({ sourceUrl: r.sourceUrl, sourceHost: r.sourceHost, checkedAt: r.retrievedAt })).toBe(true);
            expect(r.retrievedAt).toBe(new Date(clock.t).toISOString());
          }
        },
      ),
      RUNS,
    );
  });
});

describe("Feature: obscura-browser-extraction, Property 15: Silent degradation and no throw", () => {
  const junk = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.json().map((s) => JSON.parse(s)),
    fc.string(),
    fc.integer(),
  );
  const behaviours = fc.oneof(
    fc.constant("throws" as const),
    fc.constant("rejects" as const),
    fc.record({ junk }),
  );

  it("never throws and returns no value for the stop for any fake client behaviour", async () => {
    await fc.assert(
      fc.asyncProperty(behaviours, fc.boolean(), async (b, needHours) => {
        const h = harness((): never => {
          if (b === "throws") throw new Error("https://leak.example.org/secret");
          if (b === "rejects") return Promise.reject(new Error("boom")) as never;
          return b.junk as never;
        });
        const out = await h.service.extractForStops(
          [stop("p1", ["https://a.example.org/visit"], { needHours, needPrice: !needHours || true })],
          { budgetMs: 5000 },
        );
        expect(out).toBeInstanceOf(Map);
        expect(out.has("p1")).toBe(false);
      }),
      RUNS,
    );
  });

  it("tolerates malformed stops and options", async () => {
    const h = harness(okBehave);
    const weird = [null, undefined, { placeId: 1 }, { needPrice: true }] as unknown as ExtractionStopInput[];
    await expect(h.service.extractForStops(weird, { budgetMs: 5000 })).resolves.toBeInstanceOf(Map);
    await expect(h.service.extractForStops([stop("p", ["https://a.example.org/x"])], undefined as never)).resolves.toBeInstanceOf(Map);
  });

  it("a client that never resolves and ignores the abort signal ends within the budget with no value", async () => {
    const h = harness(() => new Promise<ObscuraOutcome>(() => {}), cfg({ maxBudgetMs: 1000 }));
    const t = Date.now();
    const out = await h.service.extractForStops([stop("p1", ["https://a.example.org/visit"])], { budgetMs: 1000 });
    expect(out.has("p1")).toBe(false);
    expect(Date.now() - t).toBeLessThan(4000);
  }, 10_000);
});

describe("Feature: obscura-browser-extraction, Property 16: Budget bounds", () => {
  it("makes zero client calls when the budget is below MIN_STEP_MS", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.integer({ min: -5000, max: MIN_STEP_MS - 1 }), fc.constantFrom(NaN, Infinity, -Infinity)),
        async (budgetMs) => {
          const h = harness(okBehave);
          const out = await h.service.extractForStops([stop("p1", ["https://a.example.org/visit"])], { budgetMs });
          expect(h.calls.length).toBe(0);
          expect(out.size).toBe(0);
        },
      ),
      RUNS,
    );
  });

  it("elapsed fake time never exceeds budgetMs for any per-call delays", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: MIN_STEP_MS, max: 20_000 }),
        fc.array(fc.integer({ min: 0, max: 8000 }), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 1, max: 6 }),
        async (budgetMs, delays, n) => {
          const clock = { t: T0 };
          let i = 0;
          const h = harness((req) => {
            const d = delays[i++ % delays.length];
            clock.t += Math.min(d, req.timeoutMs); // the real client is bounded by timeoutMs
            return notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url) };
          }, cfg({ maxConcurrency: 1 }), clock);
          const stops = Array.from({ length: n }, (_, k) => stop(`p${k}`, [`https://b${k}.example.org/v`]));
          await h.service.extractForStops(stops, { budgetMs });
          expect(clock.t - T0).toBeLessThanOrEqual(budgetMs);
        },
      ),
      RUNS,
    );
  });

  it("clamps the budget to maxBudgetMs", async () => {
    const clock = { t: T0 };
    const h = harness((req) => {
      clock.t += 1000;
      return notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url, "nothing") };
    }, cfg({ maxBudgetMs: 3000, maxConcurrency: 1 }), clock);
    const stops = Array.from({ length: 6 }, (_, k) => stop(`p${k}`, [`https://m${k}.example.org/v`]));
    await h.service.extractForStops(stops, { budgetMs: 60_000 });
    expect(clock.t - T0).toBeLessThanOrEqual(3000);
  });
});

describe("Feature: obscura-browser-extraction, Property 18: Counts-only log line", () => {
  const LINE = /^\[obscura-health\] attempts=\d+ ok=\d+ blocked=\d+ timeout=\d+ failed=\d+ skipped=\d+$/;
  const outcome = fc.constantFrom("ok", "blocked", "timeout", "failed", "not-found", "throws");

  it("formatHealthLine matches the format for any numbers", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(fc.integer(), fc.double({ noNaN: false, min: -1e15, max: 1e15 }), fc.constantFrom(NaN, Infinity, -Infinity)), { minLength: 6, maxLength: 6 }), (v) => {
        const line = formatHealthLine({ attempts: v[0], ok: v[1], blocked: v[2], timeout: v[3], failed: v[4], skipped: v[5] });
        expect(line).toMatch(LINE);
      }),
      { numRuns: 100 },
    );
  });

  it("emits at most one matching line per call and never includes input strings", async () => {
    await fc.assert(
      fc.asyncProperty(
        hostLabel,
        hostLabel,
        fc.array(outcome, { minLength: 1, maxLength: 6 }),
        async (hostWord, nameWord, outcomes) => {
          const secretHost = `${hostWord}secret`;
          const secretName = `${nameWord}Nm`;
          let i = 0;
          const h = harness((req) => {
            const o = outcomes[i++ % outcomes.length];
            if (o === "throws") throw new Error(`https://${secretHost}.org/err`);
            if (o === "ok") return notFoundRobots(req) ?? { kind: "ok", page: okPage(req.url) };
            return { kind: o } as ObscuraOutcome;
          }, cfg({ maxConcurrency: 1 }));
          const stops = Array.from({ length: 3 }, (_, k) => ({
            ...stop(`p${k}`, [`https://${secretHost}${k}.org/page-${secretName}`], { name: secretName }),
          }));
          await h.service.extractForStops(stops, { budgetMs: 10_000 });
          expect(h.lines.length).toBeLessThanOrEqual(1);
          for (const l of h.lines) {
            expect(l).toMatch(LINE);
            expect(l).not.toContain(secretHost);
            expect(l).not.toContain(secretName);
            expect(l).not.toContain("http");
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("counts blocked, failed and skipped outcomes in the line", async () => {
    const h = harness((req) => notFoundRobots(req) ?? { kind: "failed" });
    await h.service.extractForStops([stop("p1", ["https://a.example.org/x"]), stop("p2", [])], { budgetMs: 5000 });
    // The robots.txt 404 and the failed page both count under `failed`; the stop without URLs is `skipped`.
    expect(h.lines).toEqual(["[obscura-health] attempts=2 ok=0 blocked=0 timeout=0 failed=2 skipped=1"]);
  });
});

describe("obscura service examples", () => {
  it("a cache hit returns the original retrievedAt and opens no new page", async () => {
    const clock = { t: T0 };
    const pagesSeen: string[] = [];
    const cache = new ExtractionCache({ ttlMs: 3_600_000, blockTtlMs: 900_000 });
    const gate = new HostGate({ intervalMs: 0, blockTtlMs: 900_000 });
    const semaphore = new Semaphore(2);
    const service = createExtractionService({
      client: (async (req: ObscuraRenderRequest) => {
        if (req.kind === "robots") return { kind: "not-found" };
        pagesSeen.push(req.url);
        return { kind: "ok", page: okPage(req.url) };
      }) as never,
      config: cfg(),
      now: () => clock.t,
      cache,
      gate,
      semaphore,
      logger: () => {},
    });
    const s = stop("p1", ["https://a.example.org/visit"]);
    const first = await service.extractForStops([s], { budgetMs: 5000 });
    clock.t += 60_000;
    const second = await service.extractForStops([s], { budgetMs: 5000 });
    expect(pagesSeen.length).toBe(1);
    expect(first.get("p1")?.[0]?.retrievedAt).toBe(new Date(T0).toISOString());
    expect(second.get("p1")?.[0]?.retrievedAt).toBe(new Date(T0).toISOString());
  });

  it("a Block_Page stops later opens of the same host while other hosts still open", async () => {
    const h = harness(
      (req) => notFoundRobots(req) ?? (req.url.includes("one.example.org") ? { kind: "blocked", retryAfterSec: 30 } : { kind: "ok", page: okPage(req.url) }),
      cfg({ maxConcurrency: 1 }),
    );
    const out = await h.service.extractForStops(
      [stop("a", ["https://one.example.org/a", "https://one.example.org/b"]), stop("b", ["https://one.example.org/c"]), stop("c", ["https://two.example.org/a"])],
      { budgetMs: 10_000 },
    );
    expect(h.pages().filter((c) => c.url.includes("one.example.org")).length).toBe(1);
    expect(out.has("a")).toBe(false);
    expect(out.has("b")).toBe(false);
    expect(out.get("c")?.[0]?.price?.inr).toBe(500);
  });

  it("meals and stops without needs are never opened", async () => {
    const h = harness(okBehave);
    const out = await h.service.extractForStops(
      [stop("m", ["https://a.example.org/x"], { kind: "meal" }), stop("n", ["https://b.example.org/x"], { needPrice: false, needHours: false })],
      { budgetMs: 5000 },
    );
    expect(h.calls.length).toBe(0);
    expect(out.size).toBe(0);
  });
});
