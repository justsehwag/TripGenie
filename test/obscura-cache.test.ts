import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  EXTRACTION_CACHE_BLOCK_TTL_MS,
  EXTRACTION_CACHE_MAX_ENTRIES,
  EXTRACTION_CACHE_NONE_TTL_MS,
  EXTRACTION_CACHE_TTL_MS,
  ExtractionCache,
  cacheKey,
  deserializeResult,
  serializeResult,
} from "@/lib/obscura/cache";
import { normalizeUrl } from "@/lib/obscura/policy";
import type { CacheOutcome, ExtractionResult } from "@/lib/obscura/types";

// ---------- generators ----------

const num = fc
  .double({ noNaN: true, noDefaultInfinity: true })
  .map((x) => (x === 0 ? 0 : x));

const iso = fc
  .integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) })
  .map((ms) => new Date(ms).toISOString());

const hoursValue = fc.record({
  days: fc.array(
    fc.record({
      day: fc.constantFrom(0, 1, 2, 3, 4, 5, 6) as fc.Arbitrary<0 | 1 | 2 | 3 | 4 | 5 | 6>,
      intervals: fc.array(fc.record({ open: num, close: num }), { maxLength: 3 }),
    }),
    { maxLength: 7 },
  ),
});

const extractionResult: fc.Arbitrary<ExtractionResult> = fc
  .record({
    dataType: fc.constantFrom("attraction-price", "ticket-price", "opening-hours") as fc.Arbitrary<
      ExtractionResult["dataType"]
    >,
    sourceUrl: fc.string(),
    sourceHost: fc.string(),
    retrievedAt: iso,
    method: fc.constantFrom("obscura-text", "obscura-markdown", "obscura-eval") as fc.Arbitrary<
      ExtractionResult["method"]
    >,
    accuracy: fc.constantFrom("verified-on-page", "approximate") as fc.Arbitrary<
      ExtractionResult["accuracy"]
    >,
    price: fc.option(
      fc.record({
        inr: num,
        kind: fc.constantFrom("entry", "typical") as fc.Arbitrary<"entry" | "typical">,
        basis: fc.string(),
        needsReference: fc.boolean(),
      }),
      { nil: undefined },
    ),
    hours: fc.option(fc.record({ text: fc.string(), days: hoursValue }), { nil: undefined }),
  })
  .map((r) => {
    const out: ExtractionResult = {
      dataType: r.dataType,
      sourceUrl: r.sourceUrl,
      sourceHost: r.sourceHost,
      retrievedAt: r.retrievedAt,
      method: r.method,
      accuracy: r.accuracy,
    };
    if (r.price) out.price = r.price;
    if (r.hours) out.hours = r.hours;
    return out;
  });

const sampleResult = (retrievedAt = "2025-01-01T00:00:00.000Z"): ExtractionResult => ({
  dataType: "attraction-price",
  sourceUrl: "https://example.com/tickets",
  sourceHost: "example.com",
  retrievedAt,
  method: "obscura-text",
  accuracy: "verified-on-page",
  price: { inr: 500, kind: "entry", basis: "Adult", needsReference: false },
});

const outcomeOf = (kind: CacheOutcome["kind"]): CacheOutcome =>
  kind === "value" ? { kind, result: sampleResult() } : { kind };

const kindArb = fc.constantFrom("value", "none", "blocked") as fc.Arbitrary<CacheOutcome["kind"]>;

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);
const pathSeg = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const httpsUrl = fc
  .tuple(label, fc.constantFrom("com", "in", "org", "co.uk"), fc.array(pathSeg, { maxLength: 3 }))
  .map(([h, t, p]) => `https://${h}.${t}/${p.join("/")}`);

// ---------- Property 17: cache behaviour ----------

describe("Property 17: Cache behaviour", () => {
  // Feature: obscura-browser-extraction, Property 17: Cache behaviour
  // **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5, 9.6**

  it("defaults are 24h / 5min / 6h / 200", () => {
    expect(EXTRACTION_CACHE_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(EXTRACTION_CACHE_NONE_TTL_MS).toBe(5 * 60 * 1000);
    expect(EXTRACTION_CACHE_BLOCK_TTL_MS).toBe(6 * 60 * 60 * 1000);
    expect(EXTRACTION_CACHE_MAX_ENTRIES).toBe(200);
  });

  it("size never exceeds the maximum over any set/get sequence with increasing clock", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.array(
          fc.record({
            op: fc.constantFrom("set", "get"),
            key: fc.integer({ min: 0, max: 20 }).map((n) => `k${n}`),
            kind: kindArb,
            dt: fc.integer({ min: 0, max: 5000 }),
          }),
          { maxLength: 80 },
        ),
        (max, ops) => {
          const c = new ExtractionCache({ maxEntries: max, ttlMs: 10_000, noneTtlMs: 1_000, blockTtlMs: 5_000 });
          let now = 0;
          for (const o of ops) {
            now += o.dt;
            if (o.op === "set") c.set(o.key, outcomeOf(o.kind), now);
            else c.get(o.key, now);
            expect(c.size).toBeLessThanOrEqual(max);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("each outcome kind is a hit just before its TTL and a miss at or after it", () => {
    fc.assert(
      fc.property(
        kindArb,
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (kind, ttl, t0, extra) => {
          const opts = { ttlMs: ttl, noneTtlMs: ttl, blockTtlMs: ttl };
          const c = new ExtractionCache(opts);
          const o = outcomeOf(kind);
          c.set("k", o, t0);
          expect(c.get("k", t0 + ttl - 1)).toEqual(o);
          expect(c.get("k", t0 + ttl + extra)).toBeUndefined();
          // expired entry was deleted
          expect(c.size).toBe(0);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("uses the TTL that belongs to each kind (defaults)", () => {
    const c = new ExtractionCache();
    c.set("v", outcomeOf("value"), 0);
    c.set("n", outcomeOf("none"), 0);
    c.set("b", outcomeOf("blocked"), 0);
    expect(c.get("n", EXTRACTION_CACHE_NONE_TTL_MS - 1)).toBeDefined();
    expect(c.get("n", EXTRACTION_CACHE_NONE_TTL_MS)).toBeUndefined();
    expect(c.get("b", EXTRACTION_CACHE_NONE_TTL_MS)).toBeDefined();
    expect(c.get("b", EXTRACTION_CACHE_BLOCK_TTL_MS - 1)).toBeDefined();
    expect(c.get("b", EXTRACTION_CACHE_BLOCK_TTL_MS)).toBeUndefined();
    expect(c.get("v", EXTRACTION_CACHE_BLOCK_TTL_MS)).toBeDefined();
    expect(c.get("v", EXTRACTION_CACHE_TTL_MS - 1)).toBeDefined();
    expect(c.get("v", EXTRACTION_CACHE_TTL_MS)).toBeUndefined();
  });

  it("evicts the oldest entry first", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 }), fc.integer({ min: 1, max: 15 }), (max, extra) => {
        const c = new ExtractionCache({ maxEntries: max });
        const total = max + extra;
        for (let i = 0; i < total; i++) c.set(`k${i}`, outcomeOf("value"), 1000 + i);
        expect(c.size).toBe(max);
        const now = 1000 + total;
        for (let i = 0; i < total; i++) {
          const hit = c.get(`k${i}`, now) !== undefined;
          expect(hit).toBe(i >= total - max);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("re-setting a key makes it the newest, so it survives the next eviction", () => {
    const c = new ExtractionCache({ maxEntries: 2 });
    c.set("a", outcomeOf("value"), 1);
    c.set("b", outcomeOf("value"), 2);
    c.set("a", outcomeOf("none"), 3);
    c.set("c", outcomeOf("value"), 4);
    expect(c.get("a", 4)).toEqual({ kind: "none" });
    expect(c.get("b", 4)).toBeUndefined();
    expect(c.get("c", 4)).toBeDefined();
  });

  it("a cached value returns its original retrievedAt", () => {
    fc.assert(
      fc.property(extractionResult, fc.integer({ min: 0, max: EXTRACTION_CACHE_TTL_MS - 1 }), (r, age) => {
        const c = new ExtractionCache();
        c.set("k", { kind: "value", result: r }, 5000);
        const got = c.get("k", 5000 + age);
        expect(got?.kind).toBe("value");
        if (got?.kind === "value") expect(got.result.retrievedAt).toBe(r.retrievedAt);
      }),
      { numRuns: 100 },
    );
  });

  it("cacheKey is idempotent and ignores query strings and fragments", () => {
    fc.assert(
      fc.property(
        httpsUrl,
        fc.constantFrom("tickets", "opening-hours"),
        fc.stringMatching(/^[a-z0-9=&]{0,12}$/),
        fc.stringMatching(/^[a-z0-9]{0,8}$/),
        (url, dt, q, frag) => {
          const k = cacheKey(url, dt);
          expect(k).not.toBeNull();
          expect(cacheKey(`${url}?${q}`, dt)).toBe(k);
          expect(cacheKey(`${url}#${frag}`, dt)).toBe(k);
          expect(cacheKey(`${url}?${q}#${frag}`, dt)).toBe(k);
          const n = normalizeUrl(url);
          expect(n).not.toBeNull();
          expect(cacheKey(n as string, dt)).toBe(k);
          // data type is part of the key
          expect(cacheKey(url, `${dt}-x`)).not.toBe(k);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("cacheKey returns null for an invalid URL", () => {
    expect(cacheKey("not a url", "x")).toBeNull();
    expect(cacheKey("http://example.com/a", "x")).toBeNull();
    expect(cacheKey("", "x")).toBeNull();
  });

  it("N concurrent getOrStart calls with one key run start once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.integer(), async (n, value) => {
        const c = new ExtractionCache();
        let calls = 0;
        let resolve!: (v: number) => void;
        const gate = new Promise<number>((r) => {
          resolve = r;
        });
        const start = () => {
          calls++;
          return gate;
        };
        const ps = Array.from({ length: n }, () => c.getOrStart("same", start));
        resolve(value);
        const out = await Promise.all(ps);
        expect(calls).toBe(1);
        expect(out).toEqual(Array.from({ length: n }, () => value));
        // after settling, a new call starts again
        await c.getOrStart("same", async () => {
          calls++;
          return 0;
        });
        expect(calls).toBe(2);
      }),
      { numRuns: 50 },
    );
  });

  it("different keys each start once; a rejection is shared then cleared", async () => {
    const c = new ExtractionCache();
    let calls = 0;
    const a = c.getOrStart("a", async () => (calls++, 1));
    const b = c.getOrStart("b", async () => (calls++, 2));
    expect(await Promise.all([a, b])).toEqual([1, 2]);
    expect(calls).toBe(2);

    let failCalls = 0;
    const boom = () => {
      failCalls++;
      return Promise.reject(new Error("boom"));
    };
    const r1 = c.getOrStart("f", boom);
    const r2 = c.getOrStart("f", boom);
    await expect(r1).rejects.toThrow("boom");
    await expect(r2).rejects.toThrow("boom");
    expect(failCalls).toBe(1);
    await expect(c.getOrStart("f", async () => 7)).resolves.toBe(7);

    // a synchronous throw becomes a rejection
    await expect(
      c.getOrStart("s", () => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
  });
});

// ---------- Property 21: serialisation round trip ----------

describe("Property 21: Result serialisation round trip", () => {
  // Feature: obscura-browser-extraction, Property 21: Result serialisation round trip
  // **Validates: Requirements 16.4, 16.5**

  it("deserializeResult(serializeResult(r)) equals r", () => {
    fc.assert(
      fc.property(extractionResult, (r) => {
        expect(deserializeResult(serializeResult(r))).toEqual(r);
      }),
      { numRuns: 200 },
    );
  });

  it("returns null without throwing for arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        expect(deserializeResult(s)).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it("returns null without throwing for JSON of arbitrary values", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(deserializeResult(JSON.stringify(v))).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it("returns null when a valid result is corrupted", () => {
    const corruptions: Array<(o: Record<string, unknown>) => void> = [
      (o) => delete o.dataType,
      (o) => (o.dataType = "other"),
      (o) => delete o.sourceUrl,
      (o) => (o.sourceHost = 5),
      (o) => (o.retrievedAt = "not a date"),
      (o) => (o.method = "curl"),
      (o) => (o.accuracy = "exact"),
      (o) => (o.price = { inr: "5", kind: "entry", basis: "x", needsReference: false }),
      (o) => (o.price = { inr: 5, kind: "other", basis: "x", needsReference: false }),
      (o) => (o.price = { inr: 5, kind: "entry", basis: "x", needsReference: "no" }),
      (o) => (o.hours = { text: "x", days: { days: [{ day: 9, intervals: [] }] } }),
      (o) => (o.hours = { text: 1, days: { days: [] } }),
    ];
    fc.assert(
      fc.property(extractionResult, fc.nat({ max: corruptions.length - 1 }), (r, i) => {
        const o = JSON.parse(serializeResult({ ...r, price: sampleResult().price })) as Record<string, unknown>;
        corruptions[i](o);
        expect(deserializeResult(JSON.stringify(o))).toBeNull();
      }),
      { numRuns: 100 },
    );
  });

  it("returns null for non-string input and truncated JSON", () => {
    expect(deserializeResult(undefined as unknown as string)).toBeNull();
    expect(deserializeResult(null as unknown as string)).toBeNull();
    const s = serializeResult(sampleResult());
    expect(deserializeResult(s.slice(0, s.length - 3))).toBeNull();
    expect(deserializeResult("[]")).toBeNull();
    expect(deserializeResult("null")).toBeNull();
  });
});
