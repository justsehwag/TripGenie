// Feature: daycard-align-currency (task 6.1). Required tests: CSS text checks, markup checks,
// Properties 1-10 (fast-check, 100 runs each), /api/fx route, price-fallback conversion and
// aggregation equality. No real network: fetch is always mocked.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

import { GET as fxGET } from "@/app/api/fx/route";
import { CurrencyToggle, type CurrencyToggleProps } from "@/components/currency-toggle";
import { COUNTRY_CURRENCY_TABLE, currencyForDestination } from "@/lib/currency/country-currency";
import {
  DISPLAY_CHOICE_KEY,
  effectiveChoice,
  readChoice,
  toggleChoice,
  writeChoice,
  type DisplayChoice,
} from "@/lib/currency/display-currency";
import { localToInr, makeFormatter, toLocal, ZERO_DECIMAL, type FxContext } from "@/lib/currency/format";
import { clearFxCache, FX_ALLOWED, getRates, parseToParam, type FxResult } from "@/lib/currency/fx-service";
import { formatInr } from "@/lib/itinerary-inr";
import { applyPriceFallback, type FallbackDeps, type FallbackStopInput } from "@/lib/itinerary/price-fallback";
import { buildItineraryPdf } from "@/lib/pdf";
import { priceTierText } from "@/lib/price-tier-text";
import type { PlacePriceInfo } from "@/lib/providers/google-places";
import { aggregateTripCost } from "@/lib/trip-cost-aggregate";
import type { Activity, Itinerary, TripDay, TripPricing } from "@/lib/types";

const RUNS = { numRuns: 100 };
const ROOT = path.resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const BANNED = /confirmed|bookable|guaranteed|100% accurate/i;

/* ------------------------------------------------------------------ */
/* CSS text checks                                                      */
/* ------------------------------------------------------------------ */

describe("daycard-align-currency: CSS text", () => {
  const css = read("app/globals.css");
  const banner = css.indexOf("/* === daycard-align-currency (4.1) === */");
  const block = css.slice(banner);
  const GRID = "minmax(4.5rem, 5.25rem) minmax(0, 1fr) minmax(11rem, 14rem) 7rem";

  it("has the banner and the new rules come after the older stop-row rules", () => {
    expect(banner).toBeGreaterThan(0);
    const before = css.slice(0, banner);
    expect(before.lastIndexOf(".stop-row")).toBeGreaterThan(0);
    expect(before.lastIndexOf(".stop-row")).toBeLessThan(banner);
    expect(before.lastIndexOf(".misc-line")).toBeLessThan(banner);
    // The banner is the last section: nothing but the new block follows it.
    expect(css.indexOf("/* === daycard-align-currency (4.1) === */", banner + 10)).toBe(-1);
  });

  it("Stop row template and centre alignment", () => {
    expect(block).toMatch(
      new RegExp(
        "@media \\(min-width: 768px\\) \\{\\s*\\.planner-day \\.stop-row \\{\\s*grid-template-columns: " +
          GRID.replace(/[()]/g, "\\$&") +
          ";\\s*align-items: center;",
      ),
    );
  });

  it("Day total uses the same grid template", () => {
    const m = /\.planner-day \.planner-day__total \{([^}]*)\}/.exec(block);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("display: grid");
    expect(m![1]).toContain(`grid-template-columns: ${GRID}`);
    expect(m![1]).toContain("align-items: center");
    expect(block).toMatch(/\.planner-day__total-amount \{[^}]*grid-column: 3/);
  });

  it("no-photo :has rule gives one column", () => {
    expect(block).toContain(".planner-day.timeline__card:not(:has(> .gpm, > .day-carousel)) { grid-template-columns: 1fr; }");
  });

  it("header meta rule uses body font, normal weight", () => {
    const m = /\.planner-day \.day-toggle__meta \{([^}]*)\}/.exec(block);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("font-family: var(--font-body)");
    expect(m![1]).toContain("font-weight: 400");
    expect(block).toMatch(/\.planner-day \.timeline__head \{ align-items: center; \}/);
  });

  it("Misc line is grouped under the Day total", () => {
    expect(block).toContain(".planner-day .planner-day__total + .misc-line");
    expect(block).toContain(".planner-day .misc-line__placeholder");
  });

  it("reduced motion and currency toggle styles exist", () => {
    expect(block).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^]*\.planner-day \.stop-row__toggle \{ transition: none; \}/);
    expect(block).toMatch(/\.currency-toggle__btn \{[^}]*min-height: 44px/);
  });

  it("mobile rule puts price under the name", () => {
    expect(block).toMatch(/@media \(max-width: 767px\) \{[^}]*\.planner-day \.stop-row__price \{ grid-column: 2;/);
  });
});

/* ------------------------------------------------------------------ */
/* Markup checks                                                        */
/* ------------------------------------------------------------------ */

function toggleProps(over: Partial<CurrencyToggleProps> = {}): CurrencyToggleProps {
  return {
    international: true,
    toggle: () => undefined,
    choice: "local",
    currency: "USD",
    fxAvailable: true,
    note: "≈ Amounts in USD are approximate, converted at Frankfurter (ECB) rate of 2025-06-02.",
    attribution: false,
    ...over,
  };
}
const html = (p: CurrencyToggleProps): string => renderToStaticMarkup(createElement(CurrencyToggle, p));

describe("daycard-align-currency: markup", () => {
  const src = read("components/planner.tsx");

  it("Day total row carries the new classes", () => {
    expect(src).toContain('<div className="row planner-day__total">');
    expect(src).toContain('<span className="planner-day__total-label">Day total');
    expect(src).toContain('<span className="planner-day__total-amount">');
  });

  it("header meta sits in the day toggle and Edit stays in the head", () => {
    expect(src).toMatch(/<h3 className="planner-day__title"[^]*<span className="day-toggle__meta">[^]*<\/h3>/);
    expect(src).toContain('<div className="timeline__head">');
  });

  it("no-photo rule: the planner renders media only through DayHero/GooglePlaceMedia children", () => {
    // The CSS :has rule depends on photos being direct children; the markup must not add a placeholder.
    expect(src).not.toMatch(/gpm--empty|day-photo-placeholder/);
  });

  it("toggle shows 'Show in USD' with aria-pressed=false when INR is shown", () => {
    const h = html(toggleProps({ choice: "inr" }));
    expect(h).toContain("Show in USD");
    expect(h).toContain('aria-pressed="false"');
  });

  it("toggle shows 'Show in INR' with aria-pressed=true when local is shown", () => {
    const h = html(toggleProps({ choice: "local" }));
    expect(h).toContain("Show in INR");
    expect(h).toContain('aria-pressed="true"');
    expect(h).toContain("approximate");
  });

  it("toggle renders nothing for a non-international trip", () => {
    expect(html(toggleProps({ international: false }))).toBe("");
    expect(html(toggleProps({ currency: null }))).toBe("");
  });

  it("toggle shows the unavailable note and is disabled without a live rate", () => {
    const h = html(toggleProps({ fxAvailable: false, choice: "inr", note: null }));
    expect(h).toContain("Live exchange rate unavailable, showing INR.");
    expect(h).toContain("disabled");
  });

  it("attribution link appears only when attribution is true", () => {
    const on = html(toggleProps({ attribution: true }));
    expect(on).toContain('href="https://www.exchangerate-api.com"');
    expect(on).toContain("Rates By Exchange Rate API");
    const off = html(toggleProps({ attribution: false }));
    expect(off).not.toContain("exchangerate-api.com");
  });
});

/* ------------------------------------------------------------------ */
/* Property 1 and 2: country table                                      */
/* ------------------------------------------------------------------ */

const norm = (s: string): string =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

describe("Feature: daycard-align-currency, Property 1: country table validity", () => {
  it("codes, names and aliases are valid, unique, and resolve", () => {
    const names = new Set<string>();
    const aliasOwner = new Map<string, string>();
    for (const e of COUNTRY_CURRENCY_TABLE) {
      expect(e.currency).toMatch(/^[A-Z]{3}$/);
      expect(names.has(norm(e.country))).toBe(false);
      names.add(norm(e.country));
      expect(norm(e.country)).not.toBe("india");
      for (const a of [e.country, ...e.aliases]) {
        const k = norm(a);
        const owner = aliasOwner.get(k);
        expect(owner === undefined || owner === e.country).toBe(true);
        aliasOwner.set(k, e.country);
        expect(k).not.toBe("india");
      }
    }
  });

  it("every alias, in any letter case, resolves to its entry's code", () => {
    const pairs = COUNTRY_CURRENCY_TABLE.flatMap((e) =>
      [e.country, ...e.aliases].map((a) => ({ a, cur: e.currency })),
    );
    fc.assert(
      fc.property(fc.constantFrom(...pairs), fc.boolean(), (p, upper) => {
        const text = upper ? p.a.toUpperCase() : p.a;
        expect(currencyForDestination(text)).toBe(p.cur);
      }),
      RUNS,
    );
  });
});

describe("Feature: daycard-align-currency, Property 2: unknown or Indian destinations are not international", () => {
  it("strings with no letters name no country", () => {
    fc.assert(
      fc.property(
        fc.stringOf(fc.constantFrom(..."0123456789 ,.-/".split(""))),
        (s) => currencyForDestination(s) === null,
      ),
      RUNS,
    );
  });
  it("India and Indian trips give null", () => {
    for (const d of ["India", "Goa, India", "Delhi to Goa in India", "", "   "]) {
      expect(currencyForDestination(d)).toBeNull();
    }
  });
  it("non-string input gives null", () => {
    expect(currencyForDestination(undefined as unknown as string)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Property 3 and 4: /api/fx route and service                          */
/* ------------------------------------------------------------------ */

function res(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}
const asFetch = (f: unknown): typeof fetch => f as typeof fetch;

describe("Feature: daycard-align-currency, Property 3: FX request validation", () => {
  beforeEach(() => clearFxCache());
  afterEach(() => vi.unstubAllGlobals());

  const model = (raw: string | null): boolean => {
    if (!raw) return false;
    const parts = raw.split(",");
    return parts.length <= 5 && parts.every((p) => /^[A-Z]{3}$/.test(p) && FX_ALLOWED.has(p));
  };
  const codeArb = fc.oneof(
    fc.constantFrom("USD", "EUR", "AED", "VND", "XXX", "usd", "US", "USDD", "", "1AB"),
    fc.stringOf(fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZabc1 %&;<>".split("")), { maxLength: 5 }),
  );
  const rawArb = fc.oneof(
    fc.constant(null),
    fc.array(codeArb, { maxLength: 7 }).map((a) => a.join(",")),
    fc.string({ maxLength: 20 }),
  );

  it("parseToParam accepts exactly the valid lists", () => {
    fc.assert(
      fc.property(rawArb, (raw) => {
        const out = parseToParam(raw);
        if (model(raw)) {
          expect(out).not.toBeNull();
          expect(new Set(out)).toEqual(new Set(raw!.split(",")));
        } else {
          expect(out).toBeNull();
        }
      }),
      RUNS,
    );
  });

  it("route answers 400 and never fetches for an invalid `to`", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await fc.assert(
      fc.asyncProperty(rawArb.filter((r) => !model(r)), async (raw) => {
        const q = raw === null ? "" : `?to=${encodeURIComponent(raw)}`;
        const r = await fxGET(new Request("http://localhost/api/fx" + q));
        expect(r.status).toBe(400);
        const body = (await r.json()) as { error?: string };
        expect(typeof body.error).toBe("string");
      }),
      RUNS,
    );
    expect(f).not.toHaveBeenCalled();
  });

  it("route answers 200 with the rate for a valid `to`", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ base: "INR", date: "2025-06-02", rates: { USD: 0.012 } })),
    );
    const r = await fxGET(new Request("http://localhost/api/fx?to=USD"));
    expect(r.status).toBe(200);
    const body = (await r.json()) as FxResult;
    expect(body.available).toBe(true);
    expect(body.rates?.USD).toBe(0.012);
    expect(body.date).toBe("2025-06-02");
  });
});

describe("Feature: daycard-align-currency, Property 4: FX fallback never invents a rate", () => {
  beforeEach(() => clearFxCache());
  afterEach(() => vi.useRealTimers());

  const badBody = fc.oneof(
    fc.constant(null),
    fc.constant({}),
    fc.constant("text"),
    fc.constant({ base: "INR", date: "2025-06-02", rates: {} }),
    fc.constant({ base: "EUR", date: "2025-06-02", rates: { USD: 0.5 } }),
    fc.constant({ base: "INR", date: "not-a-date", rates: { USD: 0.5 } }),
    fc.constantFrom<unknown>(0, -1, -0.5, null, "0.5", "abc", true, [], {}).map((v) => ({
      base: "INR",
      date: "2025-06-02",
      rates: { USD: v },
    })),
  );

  it("bad bodies, non-200, throws give available:false without rates", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          badBody.map((b) => async () => res(b)),
          badBody.map((b) => async () => res(b, false)),
          fc.constant(async () => {
            throw new Error("network");
          }),
          fc.constant(async () => ({ ok: true, json: async () => { throw new SyntaxError("bad json"); } })),
        ),
        async (impl) => {
          clearFxCache();
          const out = await getRates(["USD"], asFetch(impl));
          expect(out.available).toBe(false);
          expect(out.rates).toBeUndefined();
        },
      ),
      RUNS,
    );
  });

  it("an aborted (timed out) request gives available:false", async () => {
    vi.useFakeTimers();
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const p = getRates(["USD"], asFetch(hang));
    // Two sequential 4 s attempts (primary, then the fallback provider).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toEqual({ available: false });
  });

  it("valid positive rates are returned unchanged with provider and date", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 1e-6, max: 1e4, noNaN: true }),
        fc.constantFrom("2025-01-01", "2026-11-27"),
        async (rate, date) => {
          clearFxCache();
          const out = await getRates(
            ["USD"],
            asFetch(async () => res({ base: "INR", date, rates: { USD: rate } })),
          );
          expect(out.available).toBe(true);
          expect(out.rates).toEqual({ USD: rate });
          expect(out.date).toBe(date);
          expect(out.provider).toContain("Frankfurter");
        },
      ),
      RUNS,
    );
  });

  it("uses the second provider for a code Frankfurter lacks, and fails if both fail", async () => {
    const er = res({ result: "success", base_code: "INR", time_last_update_unix: 1_750_000_000, rates: { AED: 0.04 } });
    const ok = await getRates(["AED"], asFetch(async () => er));
    expect(ok.available).toBe(true);
    expect(ok.rates).toEqual({ AED: 0.04 });
    expect(ok.provider).toBe("ExchangeRate-API");
    clearFxCache();
    const bad = await getRates(["AED"], asFetch(async () => res({ result: "error" })));
    expect(bad).toEqual({ available: false });
  });

  it("rejects invalid symbols without calling fetch", async () => {
    const f = vi.fn();
    expect(await getRates(["ZZZ"], asFetch(f))).toEqual({ available: false });
    expect(await getRates([], asFetch(f))).toEqual({ available: false });
    expect(f).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/* Property 5 and 8: conversion and rounding                            */
/* ------------------------------------------------------------------ */

function fx(currency: string, rate: number): FxContext {
  return { currency, rate, date: "2025-06-02", provider: "ECB" };
}
function parseAmount(s: string): number {
  return Number(s.replace(/[^0-9.]/g, ""));
}
const rateArb = fc.double({ min: 1e-4, max: 1000, noNaN: true });
const curArb = fc.constantFrom("USD", "EUR", "GBP", "JPY", "THB", "AED", "VND", "CHF");

describe("Feature: daycard-align-currency, Property 5: conversion and rounding accuracy", () => {
  it("unit and total amounts are within half a display unit of inr * rate", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        rateArb,
        curArb,
        fc.constantFrom<"unit" | "total">("unit", "total"),
        (inr, rate, cur, kind) => {
          const f = makeFormatter("local", fx(cur, rate));
          const out = f.money(inr, kind);
          expect(out.startsWith("≈ ")).toBe(true);
          const unit = kind === "total" || ZERO_DECIMAL.has(cur) ? 1 : 0.01;
          const exact = inr * rate;
          expect(Math.abs(parseAmount(out) - exact)).toBeLessThanOrEqual(unit / 2 + 1e-6 * Math.max(1, exact));
          expect(f.approxLabel).toContain(cur);
        },
      ),
      RUNS,
    );
  });

  it("ranges show both ends, never reversed", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 1_000_000 }), rateArb, (a, b, rate) => {
        const f = makeFormatter("local", fx("USD", rate));
        const out = f.range(Math.min(a, b), Math.max(a, b));
        expect(out.startsWith("≈ ")).toBe(true);
        const nums = out.split(" - ").map(parseAmount);
        if (nums.length === 2) expect(nums[0]).toBeLessThanOrEqual(nums[1]);
      }),
      RUNS,
    );
  });

  it("local mode without a valid rate falls back to INR", () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(makeFormatter("local", fx("USD", bad)).mode).toBe("inr");
    }
    expect(makeFormatter("local", null).mode).toBe("inr");
    expect(makeFormatter("local", { ...fx("USD", 1), currency: "usd" }).mode).toBe("inr");
  });
});

describe("Feature: daycard-align-currency, Property 8: local to INR round trip", () => {
  it("toLocal(localToInr(a, r), r) is within r/2 of a", () => {
    fc.assert(
      fc.property(fc.double({ min: 0.01, max: 1e6, noNaN: true }), fc.double({ min: 1e-3, max: 1e3, noNaN: true }), (a, r) => {
        const back = toLocal(localToInr(a, r), r);
        expect(Math.abs(back - a)).toBeLessThanOrEqual(r / 2 + 1e-9 * Math.max(1, a));
      }),
      RUNS,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Property 6 and 7: INR unchanged, converted totals agree              */
/* ------------------------------------------------------------------ */

function act(over: Partial<Activity> = {}): Activity {
  return { time: "09:00", title: "Stop", description: "", cost: 0, ...over };
}

const actArb: fc.Arbitrary<Activity> = fc.oneof(
  fc.integer({ min: 0, max: 50_000 }).map((c) => act({ cost: c, priceSource: "estimated" })),
  fc.integer({ min: 1, max: 50_000 }).map((c) => act({ cost: c, priceSource: "web", sourceHost: "example.com" })),
  fc.tuple(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 })).map(([a, b]) =>
    act({
      cost: 0,
      priceFallback: { google: { range: { lowInr: Math.min(a, b), highInr: Math.max(a, b) }, checkedAt: "2025-06-02T00:00:00Z" } },
    }),
  ),
  fc.tuple(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 })).map(([a, b]) =>
    act({
      cost: 0,
      priceFallback: { ai: { lowInr: Math.min(a, b), highInr: Math.max(a, b), basis: "typical", checkedAt: "2025-06-02T00:00:00Z" } },
    }),
  ),
  fc.constant(act({ cost: 0 })),
  fc.constant(act({ cost: 0, priceFallback: { google: { level: 2, checkedAt: "2025-06-02T00:00:00Z" } } })),
);

const itinArb: fc.Arbitrary<Itinerary> = fc
  .array(fc.array(actArb, { maxLength: 4 }), { minLength: 1, maxLength: 3 })
  .map((days) => ({
    title: "Trip",
    totalCost: 0,
    days: days.map<TripDay>((activities, i) => ({
      day: i + 1,
      date: `2025-07-${String(i + 1).padStart(2, "0")}`,
      title: `Day ${i + 1}`,
      theme: "t",
      activities,
      total: 0,
    })),
  }));

describe("Feature: daycard-align-currency, Property 6: INR display is unchanged", () => {
  it("INR formatter equals formatInr", () => {
    const f = makeFormatter("inr", fx("USD", 0.012));
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e9, noNaN: true }), (n) => {
        expect(f.money(n)).toBe(formatInr(n));
        expect(f.money(n, "total")).toBe(formatInr(n));
      }),
      RUNS,
    );
    expect(f.approxLabel).toBeNull();
  });

  it("priceTierText with the default equals the INR formatter for any stop", () => {
    const inr = makeFormatter("inr", null);
    fc.assert(
      fc.property(actArb, (a) => {
        expect(priceTierText(a, inr)).toEqual(priceTierText(a));
      }),
      RUNS,
    );
  });
});

describe("Feature: daycard-align-currency, Property 7: converted totals agree with INR totals", () => {
  it("converted grand total is within one display unit of INR total * rate; aggregate is unchanged", () => {
    fc.assert(
      fc.property(
        itinArb,
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1000, max: 60_000 }),
        fc.integer({ min: 1000, max: 20_000 }),
        rateArb,
        (itinerary, travellers, rooms, flightPp, stayRate, rate) => {
          const input = {
            itinerary,
            travellers,
            rooms,
            flight: { perPersonInr: flightPp, live: true },
            stay: { ratePerNightInr: stayRate },
            discountInr: 0,
          };
          const a = aggregateTripCost(input);
          const b = aggregateTripCost(input);
          expect(b).toEqual(a);
          const f = makeFormatter("local", fx("USD", rate));
          const shown = parseAmount(f.money(a.grandTotalInr, "total"));
          expect(Math.abs(shown - a.grandTotalInr * rate)).toBeLessThanOrEqual(0.5 + 1e-6 * Math.max(1, a.grandTotalInr * rate));
          // Back in INR the converted total is within rounding of the INR total.
          expect(Math.abs(shown / rate - a.grandTotalInr)).toBeLessThanOrEqual(0.5 / rate + 1e-6 * Math.max(1, a.grandTotalInr));
        },
      ),
      RUNS,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Property 9: toggle state                                             */
/* ------------------------------------------------------------------ */

describe("Feature: daycard-align-currency, Property 9: toggle state", () => {
  const storedArb = fc.oneof(fc.constant(null), fc.constantFrom("local", "inr"), fc.string({ maxLength: 8 }));

  it("effectiveChoice follows availability and stored validity", () => {
    fc.assert(
      fc.property(storedArb, fc.boolean(), (stored, avail) => {
        const s = readChoice({ getItem: () => stored });
        const out = effectiveChoice(s, avail);
        if (!avail) expect(out).toBe("inr");
        else expect(out).toBe(stored === "inr" ? "inr" : "local");
      }),
      RUNS,
    );
  });

  it("toggle is an involution and storage round-trips", () => {
    fc.assert(
      fc.property(fc.constantFrom<DisplayChoice>("local", "inr"), (c) => {
        expect(toggleChoice(toggleChoice(c))).toBe(c);
        expect(toggleChoice(c)).not.toBe(c);
        const m = new Map<string, string>();
        writeChoice({ setItem: (k, v) => void m.set(k, v) }, c);
        expect(m.get(DISPLAY_CHOICE_KEY)).toBe(c);
        expect(readChoice({ getItem: (k) => m.get(k) ?? null })).toBe(c);
      }),
      RUNS,
    );
  });

  it("tolerates null and throwing storage", () => {
    expect(readChoice(null)).toBeNull();
    expect(readChoice({ getItem: () => { throw new Error("blocked"); } })).toBeNull();
    expect(() => writeChoice(null, "inr")).not.toThrow();
    expect(() => writeChoice({ setItem: () => { throw new Error("blocked"); } }, "inr")).not.toThrow();
  });
});

/* ------------------------------------------------------------------ */
/* Property 10: honest labels                                           */
/* ------------------------------------------------------------------ */

describe("Feature: daycard-align-currency, Property 10: honest labels", () => {
  it("formatter and toggle strings avoid confirmation claims", () => {
    fc.assert(
      fc.property(
        curArb,
        rateArb,
        fc.constantFrom("ECB", "Frankfurter (ECB)", "ExchangeRate-API"),
        fc.constantFrom("2025-06-02", "2026-11-27"),
        fc.integer({ min: 0, max: 1_000_000 }),
        (cur, rate, provider, date, inr) => {
          const f = makeFormatter("local", { currency: cur, rate, date, provider });
          const strings = [f.money(inr), f.money(inr, "total"), f.range(inr, inr + 100), f.approxLabel ?? ""];
          for (const s of strings) expect(s).not.toMatch(BANNED);
          for (const choice of ["local", "inr"] as const) {
            for (const attribution of [true, false]) {
              expect(html(toggleProps({ choice, currency: cur, note: f.approxLabel, attribution }))).not.toMatch(BANNED);
            }
          }
          expect(html(toggleProps({ fxAvailable: false, note: null }))).not.toMatch(BANNED);
        },
      ),
      RUNS,
    );
  });

  it("PDF with a display currency still builds, and its text avoids the banned words", () => {
    const pricing: TripPricing = { flight: 1000, stay: 2000, activities: 500, gross: 3500, discount: 0, coupon: "", finalPayable: 3500, error: "" };
    const day: TripDay = { day: 1, date: "2025-07-01", title: "Day 1", theme: "t", activities: [act({ cost: 500, priceSource: "estimated" })], total: 500 };
    const bytes = buildItineraryPdf("Trip", "Delhi to Paris", [day], pricing, {
      currency: "EUR",
      rate: 0.0098,
      provider: "ExchangeRate-API",
      date: "2025-06-02",
    });
    const text = Buffer.from(bytes).toString("latin1");
    expect(text.startsWith("%PDF")).toBe(true);
    expect(text).not.toMatch(BANNED);
    expect(text).toContain("Rate: 1 INR = 0.0098 EUR");
    expect(text).toContain("Final total in INR: INR 3500");
    expect(text).toContain("Rates By Exchange Rate API");
  });
});

/* ------------------------------------------------------------------ */
/* Price fallback: Google local-currency range -> INR                   */
/* ------------------------------------------------------------------ */

describe("price fallback: Google localRange converts to INR with an injected rate", () => {
  const stop = (k: number): FallbackStopInput => ({
    placeId: `pid${k}`,
    title: `Place ${k}`,
    day: 1,
    costClass: "paid-sight",
    costBasis: "person",
    primaryType: null,
  });

  function deps(
    info: PlacePriceInfo | null,
    getRatesImpl: (s: string[]) => Promise<FxResult>,
    calls: string[][],
  ): FallbackDeps {
    return {
      fetchPriceInfo: async () => info,
      invokeModel: async (p) => {
        const data = JSON.parse(p.user.slice(p.user.indexOf("{"))) as { stops: { id: string }[] };
        return JSON.stringify({ estimates: data.stops.map((s) => ({ id: s.id, lowInr: 10, highInr: 200, basis: "typical" })) });
      },
      now: () => 1_700_000_000_000,
      remainingMs: () => 20_000,
      cache: { google: new Map(), ai: new Map() },
      getRates: async (s) => {
        calls.push(s);
        return getRatesImpl(s);
      },
    };
  }

  it("converts low and high by amount / rate and records the source range", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5000 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.double({ min: 0.001, max: 1, noNaN: true }),
        async (low, extra, rate) => {
          const calls: string[][] = [];
          const info: PlacePriceInfo = { level: null, range: null, localRange: { currency: "USD", low, high: low + extra } };
          const out = await applyPriceFallback(
            [stop(0)],
            { destination: "Paris" },
            deps(info, async () => ({ available: true, base: "INR", date: "2025-06-02", provider: "ECB", rates: { USD: rate } }), calls),
          );
          const r = out.fallback.get("pid0")?.google?.range;
          expect(r).toBeDefined();
          expect(r!.lowInr).toBe(Math.round(low / rate));
          expect(r!.highInr).toBe(Math.round((low + extra) / rate));
          expect(r!.lowInr).toBeLessThanOrEqual(r!.highInr);
          expect(r!.from).toEqual({ currency: "USD", low, high: low + extra, rate, rateDate: "2025-06-02" });
          expect(calls).toEqual([["USD"]]);
        },
      ),
      RUNS,
    );
  });

  it("drops the range when rates are unavailable or invalid (no invented rate)", async () => {
    const info: PlacePriceInfo = { level: null, range: null, localRange: { currency: "USD", low: 10, high: 20 } };
    const cases: Array<() => Promise<FxResult>> = [
      async () => ({ available: false }),
      async () => ({ available: true, date: "2025-06-02", rates: { USD: 0 } }),
      async () => ({ available: true, date: "2025-06-02", rates: {} }),
      async () => {
        throw new Error("down");
      },
    ];
    for (const c of cases) {
      const out = await applyPriceFallback([stop(0)], { destination: "Paris" }, deps(info, c, []));
      const e = out.fallback.get("pid0");
      expect(e?.google).toBeUndefined();
      expect(e?.ai).toBeDefined(); // falls through to the AI estimate, not a made-up Google range
    }
  });

  it("an INR range is used as is and never calls getRates", async () => {
    const calls: string[][] = [];
    const info: PlacePriceInfo = { level: null, range: { lowInr: 100, highInr: 300 } };
    const out = await applyPriceFallback([stop(0)], { destination: "Jaipur" }, deps(info, async () => ({ available: false }), calls));
    expect(out.fallback.get("pid0")?.google?.range).toEqual({ lowInr: 100, highInr: 300 });
    expect(calls).toEqual([]);
  });
});
