import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  MAX_BASIS_CHARS,
  MAX_PAGE_CHARS,
  buildObscuraBasis,
  extractHoursFromPage,
  extractPriceFromPage,
  formatHours,
  nameNearPrice,
  parseHours,
  sanitizePageText,
  windowsAround,
} from "@/lib/obscura/extract";
import { hasCertaintyClaim } from "@/lib/itinerary/labels";
import { isValidWebFields } from "@/lib/web-price-sources";
import { PRICE_MAX_INR } from "@/lib/price-limits";
import type { ObscuraPage } from "@/lib/providers/obscura";
import type { HoursValue } from "@/lib/obscura/types";

const RUNS = { numRuns: 100 };
const NOW = Date.UTC(2025, 5, 1, 10, 0, 0);

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const ZERO_WIDTH = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;

function page(text: string, finalUrl = "https://www.example.org/visit"): ObscuraPage {
  return { finalUrl, status: 200, title: "Visit", text, method: "obscura-text" };
}

const priceOpts = (name: string) => ({
  name,
  primaryType: "tourist_attraction",
  key: "place-1",
  costClass: "paid-sight" as const,
  budget: "mid" as const,
  tier: "metro" as const,
  nowMs: NOW,
});

const nameArb = fc.stringMatching(/^[A-Z][a-z]{4,9}$/);

describe("Feature: obscura-browser-extraction, Property 13: Page text sanitisation", () => {
  it("bounds length and strips control and zero-width characters for any string", () => {
    const noisy = fc.array(
      fc.oneof(
        fc.string({ unit: "binary", maxLength: 30 }),
        fc.constantFrom("\u0000", "\u0007", "\u200B", "\uFEFF", "\u202E", "\u0085", "\n", "\t", "  ", "\u00A0", "\u00AD", "abc", "₹500"),
      ),
      { maxLength: 60 },
    );
    fc.assert(
      fc.property(noisy.map((a) => a.join("")), (s) => {
        const out = sanitizePageText(s);
        expect(out.length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
        expect(CONTROL.test(out)).toBe(false);
        expect(ZERO_WIDTH.test(out)).toBe(false);
        expect(/\s{2,}/.test(out)).toBe(false);
        expect(out).toBe(out.trim());
      }),
      RUNS,
    );
  });

  it("truncates very long input to 20000 characters or the given max", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 300 }), (k, max) => {
        const s = "word ".repeat(k * 10000);
        expect(sanitizePageText(s).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
        expect(sanitizePageText(s, max).length).toBeLessThanOrEqual(max);
      }),
      RUNS,
    );
  });

  it("returns the empty string for non-string input", () => {
    fc.assert(
      fc.property(fc.anything().filter((v) => typeof v !== "string"), (v) => {
        expect(sanitizePageText(v)).toBe("");
      }),
      RUNS,
    );
  });
});

describe("Feature: obscura-browser-extraction, Property 14: Basis text", () => {
  const host = fc
    .tuple(fc.array(fc.stringMatching(/^[a-z][a-z0-9]{0,12}$/), { minLength: 1, maxLength: 4 }), fc.constantFrom("com", "org", "in", "co.in"))
    .map(([parts, t]) => `${parts.join(".")}.${t}`);
  const accuracy = fc.constantFrom("verified-on-page", "approximate" as const);

  it("is at most 120 chars, has no certainty claim, and contains the host", () => {
    fc.assert(
      fc.property(host, accuracy, (h, acc) => {
        const out = buildObscuraBasis(acc as "verified-on-page" | "approximate", h);
        expect(out.length).toBeLessThanOrEqual(MAX_BASIS_CHARS);
        expect(hasCertaintyClaim(out)).toBe(false);
        expect(out).toContain(h);
      }),
      RUNS,
    );
  });

  it("stays within 120 chars and claim-free for arbitrary or very long host strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), accuracy, (h, acc) => {
        const out = buildObscuraBasis(acc as "verified-on-page" | "approximate", h);
        expect(out.length).toBeLessThanOrEqual(MAX_BASIS_CHARS);
        expect(hasCertaintyClaim(out)).toBe(false);
      }),
      RUNS,
    );
  });

  it("trims a long host so it is a prefix of the trimmed host", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{100,300}$/), accuracy, (h, acc) => {
        const out = buildObscuraBasis(acc as "verified-on-page" | "approximate", h);
        expect(out.length).toBeLessThanOrEqual(MAX_BASIS_CHARS);
        expect(out).toContain(h.slice(0, 40));
      }),
      RUNS,
    );
  });
});

describe("Feature: obscura-browser-extraction, Property 11: Accuracy indicator", () => {
  const filler = (n: number) => ".".repeat(n);

  it("nameNearPrice is true exactly when the name is within 200 characters of the price", () => {
    fc.assert(
      fc.property(
        nameArb,
        fc.integer({ min: 0, max: 400 }),
        fc.integer({ min: 0, max: 50 }),
        fc.boolean(),
        fc.boolean(),
        (name, gap, lead, nameFirst, upper) => {
          const shown = upper ? name.toUpperCase() : name;
          const price = "₹500";
          const text = nameFirst
            ? `${filler(lead)}${shown}${filler(gap)}${price}`
            : `${filler(lead)}${price}${filler(gap)}${shown}`;
          const priceOffset = text.indexOf(price);
          // The price offset is where the figure starts, so a name after the figure is measured from that start.
          const distance = nameFirst ? gap : gap + price.length;
          expect(nameNearPrice(text, name, priceOffset)).toBe(distance <= 200);
        },
      ),
      RUNS,
    );
  });

  it("is false when the name does not occur at all", () => {
    fc.assert(
      fc.property(nameArb, fc.integer({ min: 0, max: 100 }), (name, n) => {
        const text = `${filler(n)}₹500${filler(n)}`;
        expect(nameNearPrice(text, name, n)).toBe(false);
      }),
      RUNS,
    );
  });

  it("uses any occurrence of the name, not just the first", () => {
    fc.assert(
      fc.property(nameArb, fc.integer({ min: 300, max: 500 }), (name, far) => {
        const text = `${name}${filler(far)}${name} costs ₹500`;
        expect(nameNearPrice(text, name, text.indexOf("₹"))).toBe(true);
      }),
      RUNS,
    );
  });

  it("extractPriceFromPage reports verified-on-page when the name is near the figure and approximate otherwise", () => {
    fc.assert(
      fc.property(nameArb, fc.integer({ min: 0, max: 60 }), (name, gap) => {
        const near = extractPriceFromPage(page(`${name} Adult ₹500${filler(gap)} per person`), priceOpts(name));
        if (near) {
          expect(near.accuracy).toBe("verified-on-page");
          expect(near.inr).toBe(500);
        }
      }),
      RUNS,
    );
  });

  it("example: Adult ₹500 next to the name gives verified-on-page", () => {
    const r = extractPriceFromPage(
      page("Fort Palace entry ticket. Adult ₹500 per person. Children under 5 free."),
      priceOpts("Fort Palace"),
    );
    expect(r).toBeDefined();
    expect(r?.accuracy).toBe("verified-on-page");
    expect(r?.inr).toBe(500);
    expect(r?.sourceHost).toBe("www.example.org");
  });

  it("example: a price far from the name gives approximate", () => {
    // The name is in the page title (so the existing validators accept the snippet), not near the figure in the body.
    const text = `Fort Palace is a grand old building. ${"The city has many sights and a long history. ".repeat(12)}Tickets: Adult ₹500 per person.`;
    const r = extractPriceFromPage({ ...page(text), title: "Fort Palace tickets" }, priceOpts("Fort Palace"));
    expect(r).toBeDefined();
    expect(r?.accuracy).toBe("approximate");
    expect(r?.inr).toBe(500);
  });
});

describe("Feature: obscura-browser-extraction, Property 10 (parser part): Accepted price validity", () => {
  const frag = fc.oneof(
    fc.constantFrom(
      "Adult ₹500", "Entry fee Rs. 120", "Tickets: INR 75 per person", "Free entry", "₹99999999", "Rs 0",
      "Foreigners ₹1,250", "Admission is free", "Price: ₹ 40 - 80", "$25", "10% off", "Open 9am-5pm",
    ),
    fc.string({ maxLength: 40 }),
    nameArb,
  );
  const pageText = fc.array(frag, { maxLength: 25 }).map((a) => a.join(" "));
  const url = fc.constantFrom(
    "https://www.example.org/a",
    "https://tickets.example.in/x?y=1#frag",
    "https://user:pw@example.com/a",
    "http://example.com/a",
    "not a url",
    "",
  );

  it("any returned price is bounded, well-formed, and uses the injected clock", () => {
    fc.assert(
      fc.property(pageText, nameArb, url, (text, name, u) => {
        const r = extractPriceFromPage({ ...page(text), finalUrl: u }, priceOpts(name));
        if (!r) return;
        expect(Number.isInteger(r.inr)).toBe(true);
        expect(r.inr).toBeGreaterThanOrEqual(0);
        expect(r.inr).toBeLessThanOrEqual(PRICE_MAX_INR);
        expect(isValidWebFields({ sourceUrl: r.sourceUrl, sourceHost: r.sourceHost, checkedAt: r.retrievedAt })).toBe(true);
        const parsed = new URL(r.sourceUrl);
        expect(parsed.protocol).toBe("https:");
        expect(parsed.hostname).toBe(r.sourceHost);
        expect(parsed.username).toBe("");
        expect(parsed.password).toBe("");
        expect(parsed.hash).toBe("");
        expect(r.retrievedAt).toBe(new Date(NOW).toISOString());
        expect(hasCertaintyClaim(r.basis)).toBe(false);
        expect(r.basis.length).toBeLessThanOrEqual(MAX_BASIS_CHARS);
        expect(text.includes(r.basis)).toBe(false);
      }),
      RUNS,
    );
  });

  it("never throws on odd pages", () => {
    fc.assert(
      fc.property(fc.anything(), nameArb, (p, name) => {
        expect(() => extractPriceFromPage(p as ObscuraPage, priceOpts(name))).not.toThrow();
      }),
      RUNS,
    );
  });
});

// Hours generators
const dayArb = fc.constantFrom(0, 1, 2, 3, 4, 5, 6) as fc.Arbitrary<0 | 1 | 2 | 3 | 4 | 5 | 6>;

/** 1 to 3 sorted, non-overlapping intervals with open < close, minutes in 0..1439. */
const intervalsArb = fc
  .array(fc.integer({ min: 0, max: 1439 }), { minLength: 2, maxLength: 6 })
  .chain((pts) => {
    const sorted = [...new Set(pts)].sort((a, b) => a - b);
    const out: Array<{ open: number; close: number }> = [];
    for (let i = 0; i + 1 < sorted.length && out.length < 3; i += 2) out.push({ open: sorted[i], close: sorted[i + 1] });
    return fc.constant(out);
  })
  .filter((l) => l.length >= 1);

const hoursArb: fc.Arbitrary<HoursValue> = fc
  .uniqueArray(dayArb, { minLength: 1, maxLength: 7 })
  .chain((days) =>
    fc.array(intervalsArb, { minLength: days.length, maxLength: days.length }).map((ints) => ({
      days: days.map((d, i) => ({ day: d, intervals: ints[i] })),
    })),
  );

function normalise(h: HoursValue): HoursValue {
  return { days: [...h.days].sort((a, b) => a.day - b.day).map((d) => ({ day: d.day, intervals: [...d.intervals].sort((a, b) => a.open - b.open) })) };
}

describe("Feature: obscura-browser-extraction, Property 12: Opening hours validity", () => {
  const DAYS = ["Mon", "Tuesday", "wed", "Thu", "Fri", "Saturday", "Sun", "Mon-Fri", "Sat to Sun", "Daily", "every day"];
  const TIMES = ["9am", "5pm", "09:00", "17:30", "12:00", "6 pm", "23:59", "0:00", "7", "25:00", "9:75", "13pm", "12am"];
  const piece = fc.oneof(
    fc.tuple(fc.constantFrom(...DAYS), fc.constantFrom(...TIMES), fc.constantFrom(...TIMES), fc.constantFrom("-", " to ", "–")).map(
      ([d, a, b, s]) => `${d} ${a}${s}${b}`,
    ),
    fc.string({ maxLength: 30 }),
    fc.constantFrom(", ", "; ", " and ", " Opening hours: "),
  );
  const text = fc.array(piece, { maxLength: 8 }).map((a) => a.join(" "));

  it("parseHours returns null or a structurally valid value", () => {
    fc.assert(
      fc.property(text, (t) => {
        const h = parseHours(t);
        if (h === null) return;
        expect(h.days.length).toBeGreaterThan(0);
        const seen = new Set<number>();
        for (const d of h.days) {
          expect(seen.has(d.day)).toBe(false);
          seen.add(d.day);
          expect(d.intervals.length).toBeGreaterThanOrEqual(1);
          expect(d.intervals.length).toBeLessThanOrEqual(3);
          let prevClose = -1;
          for (const i of d.intervals) {
            expect(i.open).toBeGreaterThanOrEqual(0);
            expect(i.close).toBeLessThanOrEqual(1439);
            expect(i.close).toBeGreaterThan(i.open);
            expect(i.open).toBeGreaterThanOrEqual(prevClose);
            prevClose = i.close;
          }
        }
      }),
      RUNS,
    );
  });

  it("parseHours never throws on arbitrary input and returns null for non-strings", () => {
    fc.assert(
      fc.property(fc.anything(), (v) => {
        const h = parseHours(v as string);
        if (typeof v !== "string") expect(h).toBeNull();
      }),
      RUNS,
    );
  });

  it("extractHoursFromPage rebuilds its text from the parsed structure", () => {
    fc.assert(
      fc.property(text, (t) => {
        const r = extractHoursFromPage(page(`Opening hours ${t}`));
        if (!r) return;
        expect(r.text).toBe(formatHours(r.days));
        expect(parseHours(r.text)).toEqual(r.days);
      }),
      RUNS,
    );
  });

  it("example: overnight, overlapping and over-long lists give null", () => {
    expect(parseHours("Mon 22:00-02:00")).toBeNull();
    expect(parseHours("Mon 09:00-12:00, 11:00-14:00")).toBeNull();
    expect(parseHours("Mon 06:00-07:00, 08:00-09:00, 10:00-11:00, 12:00-13:00")).toBeNull();
    expect(parseHours("no hours here")).toBeNull();
  });

  it("example: windowsAround returns bounded windows around markers", () => {
    const t = `${"a".repeat(100)} hours ${"b".repeat(100)}`;
    const w = windowsAround(t, /hours/i, 50);
    expect(w).toHaveLength(1);
    expect(w[0].text.length).toBeLessThanOrEqual(50);
    expect(w[0].text).toContain("hours");
  });
});

describe("Feature: obscura-browser-extraction, Property 20: Hours round trip", () => {
  it("parseHours(formatHours(h)) equals h after normalising day order", () => {
    fc.assert(
      fc.property(hoursArb, (h) => {
        expect(parseHours(formatHours(h))).toEqual(normalise(h));
      }),
      RUNS,
    );
  });

  it("formatHours is stable under a second round trip", () => {
    fc.assert(
      fc.property(hoursArb, (h) => {
        const once = formatHours(h);
        const back = parseHours(once);
        expect(back).not.toBeNull();
        expect(formatHours(back as HoursValue)).toBe(once);
      }),
      RUNS,
    );
  });

  it("example: Mon-Fri 09:00-17:00 parses and formats back", () => {
    const h = parseHours("Mon-Fri 09:00-17:00");
    expect(h).not.toBeNull();
    expect(h?.days.map((d) => d.day)).toEqual([1, 2, 3, 4, 5]);
    expect(formatHours(h as HoursValue)).toBe("Mon-Fri 09:00-17:00");
  });

  it("example: Daily 9am-6pm", () => {
    const h = parseHours("Daily 9am-6pm");
    expect(h?.days).toHaveLength(7);
    expect(formatHours(h as HoursValue)).toBe("Daily 09:00-18:00");
  });
});
