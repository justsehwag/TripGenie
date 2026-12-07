import { describe, expect, it } from "vitest";
import { FIT_TOLERANCE, fitToBudget, onGroundCostOf, toFitCandidates } from "@/lib/fit-to-budget";
import { PINNED_STOP_SENTENCE } from "@/lib/itinerary/plan-trip";
import type { Activity, Itinerary } from "@/lib/types";

function stop(title: string, cost: number, lat: number, lng: number, extra: Partial<Activity> = {}): Activity {
  return {
    time: "10:00",
    title,
    description: "A good place to spend a relaxed while.",
    cost,
    category: "sight",
    priceSource: "estimated",
    location: { lat, lng },
    photos: [`places/${title}/photos/1`],
    ...extra,
  };
}

function trip(): Itinerary {
  return {
    title: "Test trip",
    totalCost: 0,
    costUnit: "inr",
    days: [
      {
        day: 1, date: "2026-01-01", title: "D1", theme: "t", total: 0,
        activities: [
          stop("Big Show", 5000, 25.2, 55.27),
          stop("Lunch", 800, 25.2, 55.27, { category: "meal", time: "13:00" }),
          stop("Tower", 3000, 25.2, 55.28, { description: PINNED_STOP_SENTENCE }),
        ],
      },
      {
        day: 2, date: "2026-01-02", title: "D2", theme: "t", total: 0,
        activities: [stop("Park", 0, 25.21, 55.28), stop("Museum", 400, 25.22, 55.29)],
      },
      {
        day: 3, date: "2026-01-03", title: "D3", theme: "t", total: 0,
        activities: [stop("Garden", 100, 25.19, 55.26), stop("Walk", 50, 25.2, 55.3)],
      },
    ],
  };
}

const titles = (it: Itinerary) => it.days.flatMap((d) => d.activities.map((a) => a.title));

describe("fitToBudget", () => {
  it("swaps only paid, non-pinned, non-meal stops", () => {
    const it = trip();
    const r = fitToBudget(it, 100);
    expect(r.swaps.length).toBeGreaterThan(0);
    for (const s of r.swaps) expect(["Big Show", "Museum", "Garden"]).toContain(s.removedTitle);
    expect(titles(r.itinerary)).toContain("Lunch");
    expect(titles(r.itinerary)).toContain("Tower");
    expect(toFitCandidates(it).map((c) => c.activity.title)).not.toContain("Lunch");
    expect(toFitCandidates(it).map((c) => c.activity.title)).not.toContain("Tower");
  });

  it("stops once the total is within 110% of the amount", () => {
    const it = trip();
    const r = fitToBudget(it, 8000);
    expect(r.swaps).toHaveLength(1);
    expect(r.swaps[0].removedTitle).toBe("Big Show");
    expect(r.estimatedInr).toBeLessThanOrEqual(8000 * FIT_TOLERANCE);
    expect(r.withinBudget).toBe(true);
    expect(r.estimatedInr).toBe(onGroundCostOf(r.itinerary));
  });

  it("keeps the costInr of every untouched stop and recomputes totals from existing amounts", () => {
    const it = trip();
    const before = new Map(it.days.flatMap((d) => d.activities).map((a) => [a.title, a.cost]));
    const r = fitToBudget(it, 100);
    for (const a of r.itinerary.days.flatMap((d) => d.activities)) expect(a.cost).toBe(before.get(a.title));
    for (const d of r.itinerary.days) expect(d.total).toBe(d.activities.reduce((s, a) => s + a.cost, 0));
    expect(r.itinerary.totalCost).toBe(r.itinerary.days.reduce((s, d) => s + d.total, 0));
  });

  it("makes no swap when nothing cheaper exists", () => {
    const it = trip();
    it.days = it.days.map((d) => ({ ...d, activities: d.activities.map((a) => ({ ...a, cost: 100 })) }));
    const r = fitToBudget(it, 10);
    expect(r.swaps).toHaveLength(0);
    expect(r.itinerary).toBe(it);
    expect(r.withinBudget).toBe(false);
  });

  it("does nothing when already within budget", () => {
    const it = trip();
    const r = fitToBudget(it, 100000);
    expect(r.swaps).toHaveLength(0);
    expect(r.withinBudget).toBe(true);
  });

  it("adds and repeats no place across the trip", () => {
    const it = trip();
    const r = fitToBudget(it, 100);
    const after = titles(r.itinerary);
    expect(new Set(after).size).toBe(after.length);
    for (const t of after) expect(titles(it)).toContain(t);
    // a candidate left its old day for the slot it took
    for (const s of r.swaps) expect(s.fromDay).not.toBe(s.day);
  });
});
