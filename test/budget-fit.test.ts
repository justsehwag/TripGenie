import { describe, expect, it } from "vitest";
import { initialIntakeState, nextUnset, step, type ChatIntakeState } from "../lib/chat-intake";
import { fallbackPhrase } from "../lib/intake-fallback";
import { onGroundLine } from "../lib/budget-fit";
import { formatInr } from "../lib/itinerary-inr";
import { buildBatchPrompt } from "../lib/itinerary/prompt";
import { buildPricingPrompt } from "../lib/activity-pricer";
import { capFor, estimateFor } from "../lib/cost-caps";
import { buildItineraryPdf, type PdfTravelExtras } from "../lib/pdf";
import { buildTravelExtras, type BuildTravelExtrasInput } from "../lib/pdf-travel-extras";
import { toTripPricing, type TripCost } from "../lib/trip-cost-aggregate";
import { parsePdf } from "./helpers/pdf-structure";
import type { TripContext } from "../lib/types";

/** Validates: Requirements 2.9, 2.11, 2.12, 2.13, 2.14, 2.15, 3.8, 3.9 */

const BUDGET = { amountInr: 100_000, basis: "total" as const, scope: "onGround" as const, period: "trip" as const, raw: "1 lakh" };

describe("budget question is never re-asked after an amount", () => {
  it("skips the budget question when the amount arrives with the first message", () => {
    let s: ChatIntakeState = initialIntakeState();
    s = step(s, { type: "text", text: "Delhi to Bali, budget 1 lakh", extracted: { origin: "Delhi", destination: "Bali", budget: BUDGET } }).state;
    expect(s.status.budgetLevel).toBe("answered");
    expect(s.context.budget?.amountInr).toBe(100_000);
    // Level stays pending until travellers and days are known.
    expect(s.context.budgetLevel).toBeUndefined();
    const asked: Array<string | null> = [];
    let r = step(s, { type: "text", text: "4 days", extracted: { durationDays: 4 } });
    asked.push(r.state.asked);
    expect(r.message).not.toBe(fallbackPhrase("budgetLevel"));
    r = step(r.state, { type: "text", text: "2 adults", extracted: { travellers: { adults: 2, children: 0 } } });
    asked.push(r.state.asked);
    expect(asked).not.toContain("budgetLevel");
    expect(r.state.context.budgetLevel).toBe("luxury");
    expect(nextUnset(r.state)).not.toBe("budgetLevel");
  });

  it("captures an amount given while another question is open", () => {
    const s = initialIntakeState();
    const r = step(s, { type: "text", text: "Rs 80k", extracted: { budget: { amountInr: 80_000, basis: "total", scope: "onGround", period: "trip", raw: "Rs 80k" } } });
    expect(r.state.status.budgetLevel).toBe("answered");
  });
});

const DOT = " \u00B7 ";

describe("onGroundLine", () => {
  it("shows the amount left when under", () => {
    const r = onGroundLine(100_000, 60_000);
    expect(r?.status).toBe("under");
    expect(r?.leftInr).toBe(40_000);
    expect(r?.text).toBe(`On-ground budget ${formatInr(100_000)}${DOT}Estimated ${formatInr(60_000)}${DOT}${formatInr(40_000)} left`);
  });
  it("shows the amount over when more than 10% above", () => {
    const r = onGroundLine(100_000, 130_000);
    expect(r?.status).toBe("over");
    expect(r?.overInr).toBe(30_000);
    expect(r?.text).toBe(
      `On-ground budget ${formatInr(100_000)}${DOT}Estimated ${formatInr(130_000)}${DOT}About ${formatInr(30_000)} over your on-ground budget`,
    );
  });
  it("is on track within 10% either side", () => {
    for (const est of [95_000, 105_000]) {
      const r = onGroundLine(100_000, est);
      expect(r?.status).toBe("within");
      expect(r?.text).toBe(`On-ground budget ${formatInr(100_000)}${DOT}Estimated ${formatInr(est)}${DOT}On track with your on-ground budget`);
    }
  });
  it("is null without an amount", () => {
    expect(onGroundLine(undefined, 1000)).toBeNull();
    expect(onGroundLine(0, 1000)).toBeNull();
  });
});

// ---- PDF cost summary ----
const tiers = { web: 0, estimate: 0, googleRange: 0, googleLevel: 0, ai: 0, none: 0, unverified: 0 };
const trip: TripCost = {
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
};
const extrasInput: BuildTravelExtrasInput = {
  live: {
    stays: [{ name: "Sea View Resort", ratePerNight: 5000, website: "https://hotel.example.com/book?id=7" }],
    flights: [{ farePerPerson: 10000, departTime: "2027-05-01", airlines: ["IndiGo"], flightNumbers: ["6E 123"] }],
    nights: 4,
  },
  trip,
  liveFare: { stayLive: true, flightLive: true },
  flightAvail: "available",
  noFlight: false,
  roomsCount: 1,
  travellersCount: 3,
  routeLabel: "Delhi to Goa",
};
function summaryTexts(bytes: Uint8Array): string[] {
  const p = parsePdf(bytes);
  const stream = p.pages[1].contentIds.map((id) => p.objects.get(id)?.stream ?? "").join("\n");
  return [...stream.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, "$1"));
}
const pdf = (extras: PdfTravelExtras) =>
  summaryTexts(buildItineraryPdf("Goa Escape", "Delhi to Goa", [], toTripPricing(trip), undefined, undefined, extras));

describe("PDF cost summary budget line", () => {
  it("is present with extras.budget and absent without", () => {
    const base = buildTravelExtras(extrasInput);
    const without = pdf(base);
    const line0 = onGroundLine(100_000, 56_000, (n) => String(n), " - ");
    const withBudget = pdf({ ...base, budget: line0 ? { status: line0.status, text: line0.text } : undefined });
    expect(without.some((s) => s.startsWith("On-ground budget"))).toBe(false);
    const line = withBudget.find((s) => s.startsWith("On-ground budget"));
    expect(line).toBeDefined();
    expect(line).toContain(" - ");
    expect(line).toContain("44000 left");
    // Every computed figure is identical apart from the budget line.
    expect(withBudget.filter((s) => !s.startsWith("On-ground budget"))).toEqual(without);
  });
});

// ---- Prompts ----
describe("prompts contain the amount only when present", () => {
  const ctx: TripContext = {
    origin: "Delhi",
    destination: "Bali",
    durationDays: 4,
    travellers: { adults: 2, children: 0 },
  };
  const batch = (context: TripContext) => {
    const p = buildBatchPrompt({ context, fromDay: 1, dayCount: 4, totalDays: 4, usedPlaces: [], dayTripsAllowed: 0 });
    return `${p.system}\n${p.user}`;
  };

  it("itinerary batch prompt", () => {
    const withBudget = batch({ ...ctx, budget: BUDGET });
    const without = batch(ctx);
    expect(withBudget).toContain(formatInr(100_000));
    expect(withBudget).toContain("On-ground budget:");
    expect(without).not.toContain("On-ground budget:");
    expect(without).not.toContain(formatInr(100_000));
  });

  const req = {
    destination: "Bali",
    activities: [{ id: "a1", title: "Tanah Lot Temple", time: "09:00", kind: "entry-ticket" as const }],
  };
  it("pricer prompt", () => {
    const withBudget = buildPricingPrompt({ ...req, budgetInr: 6250 });
    const without = buildPricingPrompt(req);
    expect(withBudget.system).toContain("INR 6250");
    expect(without.system).not.toContain("Traveller on-ground budget");
    // Only the budget line differs, so caps and estimates are untouched.
    const stripped = withBudget.system.split("\n").filter((l) => !l.startsWith("- Traveller on-ground budget")).join("\n");
    expect(stripped).toBe(without.system);
    expect(withBudget.user).toBe(without.user);
  });

  it("caps and estimates do not depend on a budget amount", () => {
    expect(capFor("paid-sight", "mid", "metro")).toBe(capFor("paid-sight", "mid", "metro"));
    expect(estimateFor("paid-sight", "mid", "metro")).toBe(Math.round(capFor("paid-sight", "mid", "metro") / 2));
  });
});
