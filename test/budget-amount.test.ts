import { describe, expect, it } from "vitest";
import { budgetLevelFor, parseBudgetAmount, type BudgetPeriod } from "../lib/budget-amount";
import { resolveBudgetLevel } from "../lib/cost-caps";

/** Validates: Requirements 2.9, 2.10, 2.15, 3.8, 3.10 */

describe("parseBudgetAmount", () => {
  const table: Array<[string, number, "total" | "perPerson", BudgetPeriod]> = [
    ["1 lakh", 100_000, "total", "trip"],
    ["1L", 100_000, "total", "trip"],
    ["1.5 lakh", 150_000, "total", "trip"],
    ["₹1,00,000", 100_000, "total", "trip"],
    ["100000", 100_000, "total", "trip"],
    ["Rs 80k", 80_000, "total", "trip"],
    ["50k", 50_000, "total", "trip"],
    ["2 lakhs for 2 people", 200_000, "total", "trip"],
    ["budget 1 lakh per person", 100_000, "perPerson", "trip"],
    ["1 crore", 10_000_000, "total", "trip"],
    ["1.2 cr", 12_000_000, "total", "trip"],
    ["INR 75,000", 75_000, "total", "trip"],
    ["100,000", 100_000, "total", "trip"],
    ["2000 per person per day", 2_000, "perPerson", "day"],
  ];
  it.each(table)("parses %s", (text, amount, basis, period) => {
    const r = parseBudgetAmount(text);
    expect(r).not.toBeNull();
    expect(r?.amountInr).toBe(amount);
    expect(r?.basis).toBe(basis);
    expect(r?.scope).toBe("onGround");
    expect(r?.period).toBe(period);
  });

  it.each(["1", "5", "5 days", "2 adults", "3 people"])("does not read %s as an amount", (text) => {
    expect(parseBudgetAmount(text)).toBeNull();
  });

  it("returns null for word-only budgets and empty text", () => {
    for (const t of ["cheap", "budget", "luxury", "mid", ""]) expect(parseBudgetAmount(t)).toBeNull();
  });
});

describe("budgetLevelFor", () => {
  const solo = { adults: 1, children: 0 };
  const lvl = (amountInr: number) =>
    budgetLevelFor({ budget: { amountInr, basis: "total" }, travellers: solo, durationDays: 1 });

  it("uses the 1,500 and 4,000 per person per day boundaries", () => {
    expect(lvl(1499)).toBe("budget");
    expect(lvl(1500)).toBe("mid");
    expect(lvl(3999)).toBe("mid");
    expect(lvl(4000)).toBe("luxury");
  });

  it("divides by travellers and days", () => {
    expect(
      budgetLevelFor({ budget: { amountInr: 100_000, basis: "total" }, travellers: { adults: 2, children: 0 }, durationDays: 4 }),
    ).toBe("luxury");
    expect(
      budgetLevelFor({ budget: { amountInr: 100_000, basis: "total" }, travellers: { adults: 4, children: 0 }, durationDays: 5 }),
    ).toBe("luxury");
  });

  it("period day needs no days", () => {
    const day = (amountInr: number) =>
      budgetLevelFor({ budget: { amountInr, basis: "total", period: "day" }, travellers: { adults: 2, children: 0 }, durationDays: undefined });
    expect(day(6000)).toBe("mid");
    expect(day(10_000)).toBe("luxury");
  });

  it("stays pending until travellers and days are known", () => {
    const budget = { amountInr: 100_000, basis: "total" as const };
    expect(budgetLevelFor({ budget, travellers: undefined, durationDays: 4 })).toBeUndefined();
    expect(budgetLevelFor({ budget, travellers: solo, durationDays: undefined })).toBeUndefined();
  });

  it("leaves word-based budgets on the existing mapping", () => {
    expect(resolveBudgetLevel("budget")).toBe("budget");
    expect(resolveBudgetLevel("mid")).toBe("mid");
    expect(resolveBudgetLevel("luxury")).toBe("luxury");
    expect(resolveBudgetLevel(undefined)).toBe("mid");
  });
});

describe("parseBudgetAmount with the budget question open", () => {
  const asked = { askedBudget: true };
  it.each<[string, number, "total" | "perPerson", BudgetPeriod]>([
    ["2000", 2000, "total", "trip"],
    ["2000 for all 4 days", 2000, "total", "trip"],
    ["₹2,000", 2000, "total", "trip"],
    ["1500 per day", 1500, "total", "day"],
  ])("accepts %s when asked", (text, amount, basis, period) => {
    const r = parseBudgetAmount(text, asked);
    expect(r?.amountInr).toBe(amount);
    expect(r?.basis).toBe(basis);
    expect(r?.period).toBe(period);
  });

  it.each(["4 days", "2 adults", "50"])("asked: %s is not an amount", (text) => {
    expect(parseBudgetAmount(text, asked)).toBeNull();
  });

  it.each(["2000", "1", "5", "5 days", "2 adults"])("not asked: %s is not an amount", (text) => {
    expect(parseBudgetAmount(text)).toBeNull();
  });
});
