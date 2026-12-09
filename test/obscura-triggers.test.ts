import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  needsPrice,
  needsHours,
  needsFlightPrice,
  needsHotelPrice,
} from "@/lib/obscura/triggers";
import {
  pickCandidateUrls,
  isOfficialLookingHost,
  MAX_CANDIDATES_PER_ITEM,
} from "@/lib/obscura/candidates";
import type { EvidenceSet } from "@/lib/web-pricing/evidence";

const RUNS = { numRuns: 100 };

describe("Feature: obscura-browser-extraction, Property 5: Trigger functions", () => {
  const priceArb = fc.option(fc.oneof(fc.integer(), fc.string(), fc.record({ amount: fc.integer() })), {
    nil: undefined,
  });

  it("needsPrice is false for meals and priced sights, true for sights without a price", () => {
    fc.assert(
      fc.property(fc.constantFrom("sight", "meal" as const), priceArb, (kind, price) => {
        const got = needsPrice({ kind: kind as "sight" | "meal", price });
        expect(got).toBe(kind === "sight" && price === undefined);
      }),
      RUNS,
    );
    expect(needsPrice({ kind: "sight", price: null })).toBe(true);
  });

  it("needsHours is false for meals and listed hours, true for sights with null hours", () => {
    fc.assert(
      fc.property(fc.constantFrom("sight", "meal" as const), fc.boolean(), (kind, unlisted) => {
        const got = needsHours({ kind: kind as "sight" | "meal", hoursUnlisted: unlisted });
        expect(got).toBe(kind === "sight" && unlisted);
      }),
      RUNS,
    );
  });

  it("flight and hotel triggers follow status and count", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ok", "unavailable", "paused" as const),
        fc.integer({ min: 0, max: 50 }),
        (status, count) => {
          const r = { status: status as "ok" | "unavailable" | "paused", count };
          const expected = status !== "ok" || count === 0;
          expect(needsFlightPrice(r)).toBe(expected);
          expect(needsHotelPrice(r)).toBe(expected);
        },
      ),
      RUNS,
    );
  });
});

const officialHostArb = fc
  .tuple(fc.nat(999), fc.constantFrom(".gov", ".gov.in", ".nic.in", ".org"))
  .map(([n, suf]) => `site${n}${suf}`);
const otherHostArb = fc.nat(999).map((n) => `shop${n}.com`);
const hostArb = fc.oneof(officialHostArb, otherHostArb);

function setOf(urls: string[]): EvidenceSet {
  return {
    key: { name: "x" } as unknown as EvidenceSet["key"],
    kind: "sight" as unknown as EvidenceSet["kind"],
    snippets: urls.map((url) => ({ title: "t", text: "p", url, host: new URL(url).hostname })),
    checkedAtMs: 0,
  };
}

describe("Feature: obscura-browser-extraction, Property 4: Candidate ranking and limits", () => {
  const urlsArb = fc
    .array(fc.tuple(hostArb, fc.nat(9)), { maxLength: 12 })
    .map((a) => a.map(([h, p]) => `https://${h}/p${p}`));

  it("returns at most 2 URLs, all from the set, official-looking hosts first", () => {
    fc.assert(
      fc.property(urlsArb, (urls) => {
        const out = pickCandidateUrls(setOf(urls));
        expect(out.length).toBeLessThanOrEqual(MAX_CANDIDATES_PER_ITEM);
        expect(MAX_CANDIDATES_PER_ITEM).toBe(2);
        expect(new Set(out).size).toBe(out.length);
        for (const u of out) expect(urls).toContain(u);
        const flags = out.map((u) => isOfficialLookingHost(new URL(u).hostname));
        for (let i = 1; i < flags.length; i++) {
          if (flags[i]) expect(flags[i - 1]).toBe(true);
        }
        // If any official-looking URL exists in the set, the first pick is official-looking.
        const anyOfficial = urls.some((u) => isOfficialLookingHost(new URL(u).hostname));
        if (anyOfficial) expect(flags[0]).toBe(true);
      }),
      RUNS,
    );
  });

  it("ranks an officialHost match before other hosts", () => {
    fc.assert(
      fc.property(urlsArb, fc.nat(999), (urls, n) => {
        const official = `own${n}.example`;
        const all = [...urls, `https://${official}/page`];
        const out = pickCandidateUrls(setOf(all), { officialHost: official });
        expect(out[0]).toBe(`https://${official}/page`);
        expect(out.length).toBeLessThanOrEqual(2);
      }),
      RUNS,
    );
  });

  it("never exceeds the cap even when max is larger, and handles empty input", () => {
    expect(pickCandidateUrls(undefined)).toEqual([]);
    expect(pickCandidateUrls(setOf([]))).toEqual([]);
    const urls = ["a1", "a2", "a3", "a4"].map((h) => `https://${h}.com/x`);
    expect(pickCandidateUrls(setOf(urls), { max: 10 }).length).toBeLessThanOrEqual(2);
  });

  it("isOfficialLookingHost recognises the four suffixes", () => {
    for (const h of ["a.gov", "www.b.gov.in", "c.nic.in", "d.org"]) {
      expect(isOfficialLookingHost(h)).toBe(true);
    }
    expect(isOfficialLookingHost("shop.com")).toBe(false);
  });
});
