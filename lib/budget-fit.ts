/**
 * Budget helpers (chat-skip-known-fields, "Money Budget Design").
 *
 * Pure and client-safe. These only select among options and produce labels.
 * They never change a price, a cap or a total.
 */

import { formatInr } from "./itinerary-inr";
import { BUDGET_BUDGET_BELOW, BUDGET_MID_BELOW } from "./budget-amount";

export interface BudgetLike {
  amountInr: number;
  basis: "total" | "perPerson";
}

function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** Largest budget accepted at an API boundary (INR). */
export const MAX_BUDGET_INR = 100_000_000;

/** Validated budget from untrusted input, or undefined. Keeps only numbers and the basis. */
export function sanitizeBudget(
  raw: unknown,
): { amountInr: number; basis: "total" | "perPerson"; scope: "onGround"; period: "trip" | "day"; raw: string } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  const amount = b.amountInr;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 1 || amount > MAX_BUDGET_INR) return undefined;
  const basis = b.basis === "perPerson" ? "perPerson" : "total";
  const text = typeof b.raw === "string" ? b.raw.replace(/[^\p{L}\p{N}\s.,₹/-]/gu, "").slice(0, 60) : "";
  const period = b.period === "day" ? "day" : "trip";
  return { amountInr: Math.round(amount), basis, scope: "onGround", period, raw: text };
}

/** Whole-party budget in INR, or undefined when there is no usable amount. */
export function totalBudgetInr(budget: BudgetLike | undefined | null, travellers: number): number | undefined {
  if (!budget || !positive(budget.amountInr)) return undefined;
  const people = positive(travellers) ? Math.max(1, Math.trunc(travellers)) : 1;
  return Math.round(budget.basis === "perPerson" ? budget.amountInr * people : budget.amountInr);
}

/**
 * INR per person per day of on-ground spending. The input is the whole-party amount.
 * Period "trip" divides by travellers and days; period "day" divides by travellers only.
 * Undefined when inputs are unusable.
 */
export function perPersonPerDayInr(
  budgetTotalInr: number | undefined,
  travellers: number,
  days: number,
  period: "trip" | "day" = "trip",
): number | undefined {
  if (!positive(budgetTotalInr) || !positive(travellers)) return undefined;
  const people = Math.max(1, Math.trunc(travellers));
  if (period === "day") return Math.round(budgetTotalInr / people);
  if (!positive(days)) return undefined;
  return Math.round(budgetTotalInr / people / Math.max(1, Math.trunc(days)));
}

export type OnGroundStatus = "over" | "within" | "under";

export interface OnGroundLineResult {
  status: OnGroundStatus;
  budgetInr: number;
  estimatedInr: number;
  leftInr?: number;
  overInr?: number;
  text: string;
}

/**
 * On-ground budget line. Compares the on-ground estimate (activities only) with the
 * on-ground budget amount. Over: estimate > amount * 1.10. Within: amount * 0.90 to
 * amount * 1.10. Under: otherwise. Returns null without a positive amount. `sep` is the
 * separator between parts (the PDF passes " - " because WinAnsi cannot encode "·").
 */
export function onGroundLine(
  amountInr: number | undefined | null,
  estimatedInr: number,
  format: (n: number) => string = formatInr,
  sep = " · ",
): OnGroundLineResult | null {
  if (!positive(amountInr)) return null;
  const budget = Math.round(amountInr);
  const est = typeof estimatedInr === "number" && Number.isFinite(estimatedInr) ? Math.max(0, Math.round(estimatedInr)) : 0;
  const head = `On-ground budget ${format(budget)}${sep}Estimated ${format(est)}`;
  if (est > amountInr * 1.1) {
    const over = est - budget;
    return {
      status: "over",
      budgetInr: budget,
      estimatedInr: est,
      overInr: over,
      text: `${head}${sep}About ${format(over)} over your on-ground budget`,
    };
  }
  if (est >= amountInr * 0.9) {
    return { status: "within", budgetInr: budget, estimatedInr: est, text: `${head}${sep}On track with your on-ground budget` };
  }
  const left = budget - est;
  return { status: "under", budgetInr: budget, estimatedInr: est, leftInr: left, text: `${head}${sep}${format(left)} left` };
}

/**
 * One planner prompt line, or "" when there is no usable budget.
 * Example: "On-ground budget: INR 1,00,000 total (about INR 6,250
 * per person per day) for activities, meals and local transport; flights and hotels are
 * separate. Choose activities and dining that fit it; prefer free sights when tight."
 */
export function plannerBudgetPromptLine(
  budget: BudgetLike | undefined | null,
  travellers: { adults: number; children: number } | undefined,
  days: number,
): string {
  const people = travellers ? Math.max(0, travellers.adults || 0) + Math.max(0, travellers.children || 0) : 0;
  const party = people > 0 ? people : 1;
  const safe = sanitizeBudget(budget);
  const total = totalBudgetInr(safe, party);
  if (total === undefined) return "";
  const nDays = positive(days) ? Math.max(1, Math.trunc(days)) : 0;
  const perDay =
    safe && safe.period === "day"
      ? perPersonPerDayInr(total, party, nDays, "day")
      : nDays > 0
        ? perPersonPerDayInr(total, party, nDays)
        : undefined;
  const scopeText = "for activities, meals and local transport; flights and hotels are separate.";
  const tail = "Choose activities and dining that fit it; prefer free sights when tight.";
  if (perDay !== undefined && safe && (safe.period === "day" || safe.basis === "perPerson")) {
    return `On-ground budget: about ${formatInr(perDay)} per person per day ${scopeText} ${tail}`;
  }
  const perDayText = perDay !== undefined ? ` (about ${formatInr(perDay)} per person per day)` : "";
  return `On-ground budget: ${formatInr(total)} total${perDayText} ${scopeText} ${tail}`;
}
