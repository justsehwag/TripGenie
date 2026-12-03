import { describe, expect, it } from "vitest";
import { buildItineraryPdf, type PdfDisplay, type PdfTravelExtras } from "../lib/pdf";
import { buildTravelExtras, type BuildTravelExtrasInput } from "../lib/pdf-travel-extras";
import { GROUND_TRANSPORT_NOTE, NO_FLIGHTS_FOR_DATES } from "../lib/flight-availability";
import { partyFare } from "../lib/pricing";
import { toTripPricing, type TripCost } from "../lib/trip-cost-aggregate";
import { parsePdf, validatePdf } from "./helpers/pdf-structure";

/**
 * Stay_Section and Flight_Section unit tests.
 * Validates: Requirements 10.1, 10.5, 10.9, 10.10, 10.11, 10.14, 10.15, 10.16, 10.17, 8.8
 */

const tiers = { web: 0, estimate: 0, googleRange: 0, googleLevel: 0, ai: 0, none: 0, unverified: 0 };
const trip = (over: Partial<TripCost> = {}): TripCost => ({
  days: [],
  nights: 4,
  activities: { pricedInr: 6000, rangeLowInr: 0, rangeHighInr: 0, tiers },
  flightsInr: 30000,
  stayInr: 20000,
  discountInr: 0,
  grandTotalInr: 56000,
  lowTotalInr: 56000,
  highTotalInr: 56000,
  coveredDays: 0,
  requestedDays: 0,
  composition: "",
  ...over,
});

const input = (over: Partial<BuildTravelExtrasInput> = {}): BuildTravelExtrasInput => ({
  live: {
    stays: [{ name: "Sea View Resort", ratePerNight: 5000, website: "https://hotel.example.com/book?id=7" }],
    flights: [{ farePerPerson: 10000, departTime: "2027-05-01", airlines: ["IndiGo"], flightNumbers: ["6E 123"] }],
    nights: 4,
  },
  trip: trip(),
  liveFare: { stayLive: true, flightLive: true },
  flightAvail: "available",
  noFlight: false,
  roomsCount: 1,
  travellersCount: 3,
  routeLabel: "Delhi to Goa",
  ...over,
});

/** Page 2 (summary) text strings, PDF string escapes left as written except \( \) \\. */
function summaryTexts(bytes: Uint8Array): string[] {
  const p = parsePdf(bytes);
  const stream = p.pages[1].contentIds.map((id) => p.objects.get(id)?.stream ?? "").join("\n");
  return [...stream.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, "$1"));
}

const build = (extras: PdfTravelExtras | undefined, t: TripCost = trip(), display?: PdfDisplay) =>
  buildItineraryPdf("Goa Escape", "Delhi to Goa", [], toTripPricing(t), display, undefined, extras);

// The mandated tax label "approx., taxes not confirmed" is allowed; it denies confirmation rather than claiming it.
const FORBIDDEN_RE = /confirmed|booked|bookable/i;
const FORBIDDEN = { test: (s: string) => FORBIDDEN_RE.test(s === "approx., taxes not confirmed" ? "" : s) };

describe("Stay_Section and Flight_Section", () => {
  it("prints a priced hotel and flight with live labels", () => {
    const bytes = build(buildTravelExtras(input()));
    expect(validatePdf(bytes)).toEqual([]);
    const t = summaryTexts(bytes);
    for (const s of [
      "Stay", "Flight", "Sea View Resort", "Rate per night  INR 5000", "Nights  4      Rooms  1", "Total stay  INR 20000",
      "Source: Live hotel search", "Delhi to Goa", "Flight  IndiGo 6E 123", "Date  2027-05-01",
      "Per person  INR 10000", "Party fare  INR 30000", "Source: Live flight search",
    ]) expect(t).toContain(s);
    // The page disclaimer says "Estimated plan"; only the amount suffix "(Estimate" must be absent.
    expect(t.some((s) => /\(Estimate/.test(s))).toBe(false);
    expect(t.some((s) => FORBIDDEN.test(s))).toBe(false);
  });

  it("party fare equals partyFare(farePerPerson, travellers) (10.17)", () => {
    const t = summaryTexts(build(buildTravelExtras(input())));
    expect(t).toContain("Party fare  INR " + partyFare(10000, 3));
  });

  it("stay and flight totals equal toTripPricing (10.14)", () => {
    const tc = trip();
    const x = buildTravelExtras(input({ trip: tc }));
    const tp = toTripPricing(tc);
    expect(x.stayInTotalInr).toBe(tp.stay);
    expect(x.flightInTotalInr).toBe(tp.flight);
    const t = summaryTexts(build(x, tc));
    expect(t).toContain("Total stay  INR " + tp.stay);
    expect(t).toContain("Party fare  INR " + tp.flight);
    expect(t).toContain("INR " + tp.finalPayable);
  });

  it("labels an estimate with the word Estimate and never says confirmed/booked/bookable (10.5)", () => {
    const tc = trip();
    const x = buildTravelExtras(input({ trip: tc, liveFare: { stayLive: false, flightLive: false } }));
    const t = summaryTexts(build(x, tc));
    expect(t).toContain("Total stay  INR 20000  (Estimate)");
    expect(t).toContain("Party fare  INR 30000  (Estimate)");
    expect(t).toContain("Source: AI estimate");
    expect(t.some((s) => FORBIDDEN.test(s))).toBe(false);
  });

  it("prints the not-included wording and leaves the total unchanged for an excluded estimate (10.15)", () => {
    const tc = trip({ flightsInr: null, stayInr: null, grandTotalInr: 6000 });
    const x = buildTravelExtras(input({ trip: tc, liveFare: { stayLive: false, flightLive: false } }));
    expect(x.stayInTotalInr).toBe(0);
    expect(x.flightInTotalInr).toBe(0);
    const withExtras = summaryTexts(build(x, tc));
    expect(withExtras).toContain("Total stay  INR 20000  (Estimate, not included in total)");
    expect(withExtras).toContain("Party fare  INR 30000  (Estimate, not included in total)");
    expect(withExtras.some((s) => FORBIDDEN.test(s))).toBe(false);

    // The cost card (everything before the Stay_Section heading) is identical without extras.
    const without = summaryTexts(build(undefined, tc));
    const cardOf = (t: string[]) => t.slice(0, t.lastIndexOf("Stay"));
    expect(cardOf(withExtras)).toEqual(cardOf(without));
    expect(withExtras).toContain("INR 6000");
    expect(withExtras).not.toContain("INR 26000");
    expect(withExtras).not.toContain("INR 56000");
  });

  it("shows the no-hotel message and no price (10.9)", () => {
    const t = summaryTexts(build(buildTravelExtras(input({ live: { stays: [], flights: [], nights: 4 }, flightAvail: "no-flights" }))));
    expect(t).toContain("No live hotel rate available");
    expect(t.some((s) => /Rate per night|Total stay/.test(s))).toBe(false);
  });

  it("shows the ground-transport note and no price when there is no flight (10.10)", () => {
    const bytes = build(buildTravelExtras(input({ flightAvail: "no-airport", noFlight: true })));
    const t = summaryTexts(bytes);
    // em dash is U+2014, written as the WinAnsi escape \227
    expect(t).toContain(GROUND_TRANSPORT_NOTE.replace("\u2014", "\\227"));
    expect(t.some((s) => /Party fare|Per person/.test(s))).toBe(false);
  });

  it("declares WinAnsiEncoding and contains the em-dash escape for the ground-transport note", () => {
    const bytes = build(buildTravelExtras(input({ flightAvail: "no-airport", noFlight: true })));
    const raw = parsePdf(bytes).text;
    expect(GROUND_TRANSPORT_NOTE).toContain("\u2014");
    expect(raw).toContain("(No flights on this route \\227 travel by road or rail)");
    expect(raw).toMatch(/\/BaseFont \/Helvetica \/Encoding \/WinAnsiEncoding/);
    expect(raw).toMatch(/\/BaseFont \/Helvetica-Bold \/Encoding \/WinAnsiEncoding/);
  });

  it("shows NO_FLIGHTS_FOR_DATES and no price when none were found for the dates (10.11)", () => {
    const t = summaryTexts(build(buildTravelExtras(input({ flightAvail: "no-flights" }))));
    expect(t).toContain(NO_FLIGHTS_FOR_DATES);
    expect(t.some((s) => /Party fare|Per person/.test(s))).toBe(false);
  });

  it("defaults to the fallback messages when no extras are passed (10.1)", () => {
    const t = summaryTexts(build(undefined));
    expect(t).toContain("No live hotel rate available");
    expect(t).toContain(NO_FLIGHTS_FOR_DATES);
  });

  it("prints provider and exact URL when a booking URL exists, provider only when absent (10.6, 10.7)", () => {
    const withUrl = summaryTexts(build(buildTravelExtras(input())));
    expect(withUrl).toContain("Provider: Hotel website");
    expect(withUrl).toContain("URL: https://hotel.example.com/book?id=7");

    const noUrl = summaryTexts(build(buildTravelExtras(input({
      live: { stays: [{ name: "Sea View Resort", ratePerNight: 5000 }], flights: [{ farePerPerson: 10000 }], nights: 4 },
    }))));
    expect(noUrl.some((s) => /^URL:|https?:\/\//.test(s))).toBe(false);
    expect(noUrl).not.toContain("Provider: Hotel website");
  });

  it("prints each tax label exactly, on its own line right after the main amount, amounts unchanged (4.3, 4.4)", () => {
    const labelled = (label: string, over: Partial<BuildTravelExtrasInput> = {}) => {
      const x = buildTravelExtras(input(over));
      if (x.stay?.kind === "priced") x.stay.taxLabel = label;
      if (x.flight?.kind === "priced") x.flight.taxLabel = label;
      return summaryTexts(build(x));
    };
    const cases: Array<[string, string, string]> = [
      ["incl. taxes & fees", "", "live"],
      ["taxes & fees may be extra", "", "live"],
      ["approx., taxes not confirmed", "  (Estimate)", "estimate"],
    ];
    for (const [label, suffix, mode] of cases) {
      const t = labelled(label, mode === "live" ? {} : { liveFare: { stayLive: false, flightLive: false } });
      const i = t.indexOf("Total stay  INR 20000" + suffix);
      const j = t.indexOf("Party fare  INR 30000" + suffix);
      expect(i).toBeGreaterThan(-1);
      expect(j).toBeGreaterThan(-1);
      expect(t[i + 1]).toBe(label);
      expect(t[j + 1]).toBe(label);
    }
  });
  it("prints no tax label for no-data slots", () => {
    const t = summaryTexts(build(buildTravelExtras(input({ live: { stays: [], flights: [], nights: 4 }, flightAvail: "no-flights" }))));
    expect(t.some((s) => /taxes/.test(s))).toBe(false);
    expect(summaryTexts(build(undefined)).some((s) => /taxes/.test(s))).toBe(false);
  });

  it("uses the display currency and prints the FX note for a non-INR display (10.8)", () => {
    const display: PdfDisplay = { currency: "USD", rate: 0.012, provider: "fixed-test", date: "2027-01-01" };
    const tc = trip();
    const t = summaryTexts(build(buildTravelExtras(input({ trip: tc })), tc, display));
    expect(t).toContain("Total stay  USD 240");
    expect(t).toContain("Party fare  USD 360");
    expect(t).toContain("Rate: 1 INR = 0.012 USD  -  fixed-test  -  2027-01-01");
    expect(t).toContain("Final total in INR: INR 56000");
  });
});
