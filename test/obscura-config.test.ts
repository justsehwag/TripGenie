import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  obscuraBlockTtlMs,
  obscuraCacheTtlMs,
  obscuraDomainIntervalMs,
  obscuraEnabled,
  obscuraMaxBudgetMs,
  obscuraMaxConcurrency,
  obscuraPageTimeoutMs,
  obscuraRuntimeConfig,
} from "../lib/config";

const VARS = [
  "TRIPGENIE_OBSCURA_ENABLED",
  "OBSCURA_BASE_URL",
  "OBSCURA_AUTH_TOKEN",
  "OBSCURA_SECRET_HEADER_NAME",
  "OBSCURA_SECRET_HEADER_VALUE",
  "OBSCURA_USER_AGENT_CONTACT",
  "OBSCURA_DOMAIN_DENYLIST_EXTRA",
  "OBSCURA_DOMAIN_INTERVAL_MS",
  "OBSCURA_MAX_CONCURRENCY",
  "OBSCURA_PAGE_TIMEOUT_MS",
  "OBSCURA_MAX_BUDGET_MS",
  "OBSCURA_CACHE_TTL_MS",
  "OBSCURA_BLOCK_TTL_MS",
] as const;

const FLAG = "TRIPGENIE_OBSCURA_ENABLED";

let saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  saved = {};
  for (const v of VARS) {
    saved[v] = process.env[v];
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of VARS) setEnv(v, saved[v]);
});

// Feature: obscura-browser-extraction, Property 1: Flag accessor
describe("obscuraEnabled (Property 1)", () => {
  it("is true exactly for trimmed, case-insensitive 'true' or '1'", () => {
    // **Validates: Requirements 1.1**
    fc.assert(
      fc.property(fc.string(), (raw) => {
        process.env[FLAG] = raw;
        const t = raw.trim().toLowerCase();
        expect(obscuraEnabled()).toBe(t === "true" || t === "1");
      }),
      { numRuns: 200 },
    );
  });

  it("accepts case and whitespace variants of true/1 and is false when unset", () => {
    for (const v of ["true", "TRUE", " True ", "1", " 1\n", "\ttrUE"]) {
      process.env[FLAG] = v;
      expect(obscuraEnabled()).toBe(true);
    }
    for (const v of ["", "0", "false", "yes", "on", "11", "tru"]) {
      process.env[FLAG] = v;
      expect(obscuraEnabled()).toBe(false);
    }
    delete process.env[FLAG];
    expect(obscuraEnabled()).toBe(false);
  });
});

const VALID_BASES: Array<[string, string]> = [
  ["https://obscura.internal", "https://obscura.internal"],
  ["https://obscura.internal/", "https://obscura.internal"],
  ["https://obscura.internal:8443/api//", "https://obscura.internal:8443/api"],
  ["  https://sidecar.example.org/x/  ", "https://sidecar.example.org/x"],
];
const INVALID_BASES = [
  "",
  "   ",
  "http://obscura.internal",
  "ftp://obscura.internal",
  "https://user:pw@obscura.internal",
  "https://user@obscura.internal",
  "not a url",
  "obscura.internal",
];
const VALID_CONTACTS = ["https://tripgenie.app/contact", "https://crawler.tripgenie.dev/about"];
const INVALID_CONTACTS = [
  "",
  "http://tripgenie.app/contact",
  "https://example.com/contact",
  "https://example.com",
  "https://EXAMPLE.com/x",
  "https://u:p@tripgenie.app/c",
  "not a url",
  "https://tripgenie.app/a b",
];

const tokenArb = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc.string({ minLength: 32, maxLength: 80 }).filter((s) => !/[\r\n]/.test(s)),
  fc.tuple(fc.string({ minLength: 16, maxLength: 24 }), fc.string({ minLength: 16, maxLength: 24 })).map(
    ([a, b]) => `${a}\n${b}`,
  ),
);

function tokenValid(raw: string): boolean {
  const t = raw.trim();
  return t.length >= 32 && !/[\r\n]/.test(t);
}

describe("obscuraRuntimeConfig (Property 1)", () => {
  it("is non-null only when flag, base URL, token and contact are all valid", () => {
    // **Validates: Requirements 1.1, 1.4**
    const baseArb = fc.oneof(
      fc.constantFrom(...VALID_BASES.map(([r]) => r)),
      fc.constantFrom(...INVALID_BASES),
    );
    const contactArb = fc.constantFrom(...VALID_CONTACTS, ...INVALID_CONTACTS);
    fc.assert(
      fc.property(fc.string(), baseArb, tokenArb, contactArb, (flag, base, token, contact) => {
        process.env[FLAG] = flag;
        process.env.OBSCURA_BASE_URL = base;
        process.env.OBSCURA_AUTH_TOKEN = token;
        process.env.OBSCURA_USER_AGENT_CONTACT = contact;

        const t = flag.trim().toLowerCase();
        const baseOk = VALID_BASES.some(([r]) => r === base);
        const contactOk = VALID_CONTACTS.includes(contact);
        const expectNonNull = (t === "true" || t === "1") && baseOk && tokenValid(token) && contactOk;

        const cfg = obscuraRuntimeConfig();
        expect(cfg !== null).toBe(expectNonNull);
        if (cfg) {
          expect(cfg.baseUrl).toBe(VALID_BASES.find(([r]) => r === base)![1]);
          expect(cfg.token).toBe(token.trim());
          expect(cfg.contact).toBe(contact);
          expect(cfg.token.length).toBeGreaterThanOrEqual(32);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("returns the resolved settings (with defaults) for a fully configured environment", () => {
    process.env[FLAG] = "true";
    process.env.OBSCURA_BASE_URL = "https://obscura.internal/";
    process.env.OBSCURA_AUTH_TOKEN = "a".repeat(32);
    process.env.OBSCURA_USER_AGENT_CONTACT = "https://tripgenie.app/contact";
    expect(obscuraRuntimeConfig()).toEqual({
      baseUrl: "https://obscura.internal",
      token: "a".repeat(32),
      header: null,
      contact: "https://tripgenie.app/contact",
      denylistExtra: [],
      domainIntervalMs: 5000,
      maxConcurrency: 2,
      pageTimeoutMs: 6000,
      maxBudgetMs: 6000,
      cacheTtlMs: 86400000,
      blockTtlMs: 21600000,
    });
  });

  it("is null when the token is 31 characters", () => {
    process.env[FLAG] = "1";
    process.env.OBSCURA_BASE_URL = "https://obscura.internal";
    process.env.OBSCURA_AUTH_TOKEN = "a".repeat(31);
    process.env.OBSCURA_USER_AGENT_CONTACT = "https://tripgenie.app/contact";
    expect(obscuraRuntimeConfig()).toBeNull();
  });
});

// Feature: obscura-browser-extraction, Property 19: Configuration clamping
const NUMERIC: Array<{ name: string; fn: () => number; def: number; min: number; max: number }> = [
  { name: "OBSCURA_DOMAIN_INTERVAL_MS", fn: obscuraDomainIntervalMs, def: 5000, min: 1000, max: 60000 },
  { name: "OBSCURA_MAX_CONCURRENCY", fn: obscuraMaxConcurrency, def: 2, min: 1, max: 4 },
  { name: "OBSCURA_PAGE_TIMEOUT_MS", fn: obscuraPageTimeoutMs, def: 6000, min: 1000, max: 10000 },
  { name: "OBSCURA_MAX_BUDGET_MS", fn: obscuraMaxBudgetMs, def: 6000, min: 1000, max: 10000 },
  { name: "OBSCURA_CACHE_TTL_MS", fn: obscuraCacheTtlMs, def: 86400000, min: 60000, max: 604800000 },
  { name: "OBSCURA_BLOCK_TTL_MS", fn: obscuraBlockTtlMs, def: 21600000, min: 60000, max: 21600000 },
];

describe("numeric accessors (Property 19)", () => {
  for (const { name, fn, def, min, max } of NUMERIC) {
    describe(name, () => {
      it("returns the default when unset, empty or malformed", () => {
        // **Validates: Requirements 13.1, 13.2**
        delete process.env[name];
        expect(fn()).toBe(def);
        for (const v of ["", "   ", "abc", "1e3", "0x10", "12abc", "NaN", "Infinity", "--5", "1,000", "."]) {
          process.env[name] = v;
          expect(fn()).toBe(def);
        }
      });

      it("always returns an integer within bounds for any string", () => {
        // **Validates: Requirements 13.1, 13.2**
        fc.assert(
          fc.property(fc.string(), (raw) => {
            process.env[name] = raw;
            const r = fn();
            expect(Number.isInteger(r)).toBe(true);
            expect(r).toBeGreaterThanOrEqual(min);
            expect(r).toBeLessThanOrEqual(max);
          }),
          { numRuns: 200 },
        );
      });

      it("clamps any integer into [min, max] and keeps in-range values", () => {
        // **Validates: Requirements 13.1, 13.2**
        fc.assert(
          fc.property(fc.integer({ min: -2_000_000_000, max: 2_000_000_000 }), (n) => {
            process.env[name] = String(n);
            expect(fn()).toBe(Math.min(max, Math.max(min, n)));
          }),
          { numRuns: 200 },
        );
        fc.assert(
          fc.property(fc.integer({ min, max }), (n) => {
            process.env[name] = ` ${n} `;
            expect(fn()).toBe(n);
          }),
          { numRuns: 100 },
        );
      });
    });
  }
});

describe("environment lists (Requirement 13.4)", () => {
  it("names every Obscura variable in amplify.yml and next.config.ts", () => {
    // **Validates: Requirements 13.4**
    const root = resolve(__dirname, "..");
    const amplify = readFileSync(resolve(root, "amplify.yml"), "utf8");
    const next = readFileSync(resolve(root, "next.config.ts"), "utf8");
    const wordIn = (text: string, name: string) =>
      new RegExp(`(^|[^A-Z0-9_])${name}([^A-Z0-9_]|$)`).test(text);
    for (const v of VARS) {
      expect(wordIn(amplify, v), `amplify.yml missing ${v}`).toBe(true);
      expect(wordIn(next, v), `next.config.ts missing ${v}`).toBe(true);
    }
  });
});
