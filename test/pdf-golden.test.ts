import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { buildItineraryPdf, type PdfDisplay } from "@/lib/pdf";
import type { TripDay, TripPricing } from "@/lib/types";
import { parsePdf, validatePdf } from "./helpers/pdf-structure";

/**
 * Golden baseline for buildItineraryPdf with no images and no extras.

 * Validates: Requirements 4.2, 4.3, 8.5, 8.7
 */

const pricing: TripPricing = {
  flight: 8200, stay: 12000, activities: 3400, gross: 23600,
  discount: 1000, coupon: "WELCOME", finalPayable: 22600, error: "",
};

const makeDays = (n: number): TripDay[] =>
  Array.from({ length: n }, (_, i) => {
    const day = i + 1;
    const activities = Array.from({ length: 5 }, (_, k) => ({
      time: `${String(8 + k * 2).padStart(2, "0")}:00`,
      title: `Stop ${day}.${k + 1} (Caf\u00e9 \\ Fort)`,
      description: `Fixed description for day ${day} stop ${k + 1}, with enough words to exercise line wrapping across the card width.`,
      cost: 100 * (k + 1),
    }));
    return {
      day,
      date: `2027-05-${String(((i % 28) + 1)).padStart(2, "0")}`,
      title: `Day ${day} in Goa`,
      theme: "Beaches and heritage",
      activities,
      total: activities.reduce((s, a) => s + a.cost, 0),
    };
  });

const display: PdfDisplay = { currency: "USD", rate: 0.012, provider: "fixed-test", date: "2027-01-01" };

const CASES: Array<{ name: string; days: TripDay[]; display?: PdfDisplay }> = [
  { name: "empty-trip", days: [] },
  { name: "empty-trip-display", days: [], display },
  { name: "1-day", days: makeDays(1) },
  { name: "1-day-display", days: makeDays(1), display },
  { name: "30-days", days: makeDays(30) },
  { name: "30-days-display", days: makeDays(30), display },
];

const build = (c: (typeof CASES)[number]) =>
  buildItineraryPdf("Goa Escape", "Delhi to Goa", c.days, pricing, c.display);

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("pdf golden baseline (no images, no extras)", () => {
  for (const c of CASES) {
    it(`${c.name}: structurally valid`, () => {
      const bytes = build(c);
      expect(validatePdf(bytes)).toEqual([]);
      const p = parsePdf(bytes);
      expect(p.pages).toHaveLength(c.days.length + 2);
      for (const pg of p.pages) expect(pg.doNames).toEqual([]);
    });

    it(`${c.name}: deterministic`, () => {
      expect(sha(build(c))).toBe(sha(build(c)));
    });
  }
});
