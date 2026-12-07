import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { budgetLevelFor, parseBudgetAmount, type BudgetBasis, type BudgetPeriod } from "../lib/budget-amount";
import { onGroundLine, plannerBudgetPromptLine } from "../lib/budget-fit";
import { fallbackExtractForField, fallbackPhrase } from "../lib/intake-fallback";
import { formatInr } from "../lib/itinerary-inr";
import { buildBatchPrompt } from "../lib/itinerary/prompt";
import { buildItineraryPdf } from "../lib/pdf";
import { buildTravelExtras, type BuildTravelExtrasInput } from "../lib/pdf-travel-extras";
import { toTripPricing, type TripCost } from "../lib/trip-cost-aggregate";
import { parsePdf } from "./helpers/pdf-structure";
import type { TripContext } from "../lib/types";

/** Validates: Requirements 2.9, 2.10, 2.11, 2.12, 2.13, 2.14, 2.15, 3.8, 3.9, 3.10 (budget-revision) */

const ROOT = resolve(__dirname, "..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

describe("budget-revision: parsing", () => {
  it("revision parse table", () => {
    const rows: Array<[string, number, BudgetBasis, BudgetPeriod]> = [
      ["40k for food and activities", 40_000, "total", "trip"],
      ["2000 per person per day", 2_000, "perPerson", "day"],
      ["1 lakh excluding flights and hotel", 100_000, "total", "trip"],
      ["₹3,000 per day", 3_000, "total", "day"],
    ];
    for (const [text, amount, basis, period] of rows) {
      const r = parseBudgetAmount(text);
      expect(r, text).not.toBeNull();
      expect(r?.amountInr, text).toBe(amount);
      expect(r?.basis, text).toBe(basis);
      expect(r?.period, text).toBe(period);
      expect(r?.scope, text).toBe("onGround");
    }
  });

  it("revision negatives are not amounts", () => {
    for (const t of ["1", "5 days", "2 adults"]) expect(parseBudgetAmount(t), t).toBeNull();
  });
});

describe("budget-revision: level thresholds for every period and basis", () => {
  // 2 travellers, 3 days. Whole-party amount that equals `pppd` per person per day.
  const people = 2;
  const days = 3;
  const combos: Array<[BudgetBasis, BudgetPeriod, number]> = [
    ["total", "trip", people * days],
    ["perPerson", "trip", days],
    ["total", "day", people],
    ["perPerson", "day", 1],
  ];
  const cases: Array<[number, "budget" | "mid" | "luxury"]> = [
    [1499, "budget"],
    [1500, "mid"],
    [3999, "mid"],
    [4000, "luxury"],
  ];
  for (const [basis, period, factor] of combos) {
    for (const [pppd, level] of cases) {
      it(`${basis}/${period}: ${pppd} per person per day is ${level}`, () => {
        expect(
          budgetLevelFor({
            budget: { amountInr: pppd * factor, basis, period },
            travellers: { adults: 2, children: 0 },
            durationDays: days,
          }),
        ).toBe(level);
      });
    }
  }
});

describe("budget-revision: chips, placeholder and question", () => {
  const src = read("components/concierge-home.tsx");

  it("budget chips are in order with the amount chip last", () => {
    expect(src).toMatch(/budgetLevel:\s*\["Budget", "Mid-range", "Luxury", AMOUNT_CHIP\]/);
    expect(src).toContain('const AMOUNT_CHIP = "Enter amount (₹)";');
  });

  it("amount placeholder only after the amount chip; default placeholder names both options", () => {
    expect(src).toContain('const AMOUNT_PLACEHOLDER = "e.g. 40,000 for food & activities";');
    expect(src).toMatch(/f === "budgetLevel" && amountMode\) return AMOUNT_PLACEHOLDER/);
    expect(src).toContain('budgetLevel: "Budget, Mid-range, Luxury or ₹ amount"');
  });

  it("question text names the style and the amount option", () => {
    const q = fallbackPhrase("budgetLevel");
    expect(q).toContain("style");
    expect(q).toContain("amount");
    expect(q).toContain("₹");
  });

  it("Mid-range maps to mid", () => {
    expect(fallbackExtractForField("Mid-range", {} as TripContext, "budgetLevel").budgetLevel).toBe("mid");
  });

  it("the amount chip does not submit: it is filtered out of the submitting chip map", () => {
    expect(src).toContain("activeSuggestions.filter((p) => p !== AMOUNT_CHIP).map((prompt) => (");
    const i = src.indexOf("activeSuggestions.filter((p) => p !== AMOUNT_CHIP)");
    const j = src.indexOf("onClick={() => submit(prompt)}", i);
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(i);
    // The amount chip's own button only opens amount entry.
    const k = src.indexOf("activeSuggestions.includes(AMOUNT_CHIP)", j);
    const amountBlock = src.slice(k, src.indexOf("</button>", k));
    expect(amountBlock).toContain("setAmountMode(true)");
    expect(amountBlock).not.toContain("submit(");
  });
});

describe("budget-revision: on-ground comparison thresholds", () => {
  it("over at 110.1%, within at exactly 110% and 100%, under shows left", () => {
    expect(onGroundLine(1000, 1101)?.status).toBe("over");
    expect(onGroundLine(1000, 1100)?.status).toBe("within");
    expect(onGroundLine(1000, 1000)?.status).toBe("within");
    const under = onGroundLine(1000, 500);
    expect(under?.status).toBe("under");
    expect(under?.text).toContain(`${formatInr(500)} left`);
  });
});

describe("budget-revision: planner prompt line", () => {
  const two = { adults: 2, children: 0 };
  it("has total and per person per day with an amount, empty without", () => {
    const line = plannerBudgetPromptLine({ amountInr: 100_000, basis: "total" }, two, 4);
    expect(line).toContain(`On-ground budget: ${formatInr(100_000)} total (about ${formatInr(12_500)} per person per day)`);
    expect(plannerBudgetPromptLine(undefined, two, 4)).toBe("");
  });

  it("a level only leaves the batch prompt without budget text and unchanged", () => {
    const ctx: TripContext = { origin: "Delhi", destination: "Bali", durationDays: 4, travellers: two };
    const mk = (context: TripContext) => {
      const p = buildBatchPrompt({ context, fromDay: 1, dayCount: 4, totalDays: 4, usedPlaces: [], dayTripsAllowed: 0 });
      return `${p.system}\n${p.user}`;
    };
    const levelOnly = mk({ ...ctx, budgetLevel: "mid" });
    expect(levelOnly).not.toContain("On-ground budget");
    expect(levelOnly).not.toContain(formatInr(100_000));
  });
});

// ---- PDF: hotel choice, stay text and ASCII budget line ----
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
    stays: [
      { name: "Pricey Palace", ratePerNight: 9000, website: "https://pricey.example.com" },
      { name: "Sea View Resort", ratePerNight: 5000, website: "https://hotel.example.com/book?id=7" },
    ],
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

describe("budget-revision: stay choice and PDF line do not depend on the amount", () => {
  const without = buildTravelExtras(extrasInput);
  const withAmount = buildTravelExtras({ ...extrasInput, budgetInr: 10_000, onGroundEstimateInr: 6000 });
  const pdf = (e: typeof without) =>
    summaryTexts(buildItineraryPdf("Goa Escape", "Delhi to Goa", [], toTripPricing(trip), undefined, undefined, e));

  it("hotel choice is identical with and without an amount, even when the amount is tight", () => {
    expect(withAmount.stay).toEqual(without.stay);
    expect(withAmount.stay.kind).toBe("priced");
    expect((withAmount.stay as { hotelName: string }).hotelName).toBe("Sea View Resort");
    expect(withAmount.stayInTotalInr).toBe(without.stayInTotalInr);
  });

  it("PDF stay text is identical apart from the budget line", () => {
    const a = pdf(withAmount).filter((s) => !s.startsWith("On-ground budget"));
    expect(a).toEqual(pdf(without));
  });

  it("a level only (no amount) produces no budget line in extras or PDF", () => {
    expect("budget" in without).toBe(false);
    expect(pdf(without).some((s) => s.startsWith("On-ground budget"))).toBe(false);
  });

  it("the PDF budget line is pure ASCII with a ' - ' separator", () => {
    expect(withAmount.budget).toBeDefined();
    const line = pdf(withAmount).find((s) => s.startsWith("On-ground budget"));
    expect(line).toBeDefined();
    expect(line).toContain(" - ");
    expect(line).not.toContain("·");
    for (const ch of line as string) expect(ch.charCodeAt(0)).toBeLessThanOrEqual(0x7e);
    for (const ch of withAmount.budget!.text) expect(ch.charCodeAt(0)).toBeLessThanOrEqual(0x7e);
  });
});

describe("budget-revision: stay-share text is gone", () => {
  it("'Over budget for this trip' appears nowhere in lib/ or components/", () => {
    const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = resolve(dir, n);
        return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
      });
    for (const f of [...walk(resolve(ROOT, "lib")), ...walk(resolve(ROOT, "components"))]) {
      expect(readFileSync(f, "utf8").includes("Over budget for this trip"), f).toBe(false);
    }
  });
});

describe("intake fallback budgetLevel with a plain number", () => {
  it("records 2000 for '2000 for all 4 days' and does not leave budget unanswered", () => {
    const out = fallbackExtractForField("2000 for all 4 days", {} as TripContext, "budgetLevel");
    expect(out.budget?.amountInr).toBe(2000);
    expect(out.budget?.basis).toBe("total");
    expect(out.budget?.period).toBe("trip");
  });
});
