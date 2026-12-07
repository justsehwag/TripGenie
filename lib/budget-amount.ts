// Pure, client-safe money budget parser. Spec: chat-skip-known-fields ("Money Budget Design").
// "1 lakh", "Rs 80k", "₹1,00,000", "2.5 crore", "50k per person".

export type BudgetBasis = "total" | "perPerson";

export type BudgetPeriod = "trip" | "day";

export interface BudgetAmount {
  amountInr: number;
  basis: BudgetBasis;
  /** The amount covers on-ground spending only (flights and hotels are separate). */
  scope: "onGround";
  period: BudgetPeriod;
  raw: string;
}

export type BudgetLevelName = "budget" | "mid" | "luxury";

const NUM = String.raw`\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const CANDIDATE = new RegExp(
  String.raw`(?<![A-Za-z0-9.,])((?:₹|rs\.?|inr)\s*)?(${NUM})(?:\s*(crores?|cr|lakhs?|lacs?|l|k)(?![A-Za-z0-9]))?`,
  "gi",
);
const NOT_AMOUNT_AFTER =
  /^\s*(?:days?|nights?|people|persons?|adults?|travell?ers?|guys|pax|friends|kids?|children|members?|years?|yrs?|weeks?|months?|hours?|hrs?|km|kms|stars?|%|per\s*cent|st|nd|rd|th)\b/i;
const BUDGET_BEFORE = /\bbudget\s*(?:of|is|around|about|:|-)?\s*$/i;
const BUDGET_AFTER = /^\s*(?:rs\.?|inr|₹)?\s*budget\b/i;
const PER_PERSON = /\bper\s*(?:person|head|adult|traveller|traveler)\b|\beach\b|\bpp\b|\/\s*(?:person|head)\b/i;

const PER_DAY = /\bper\s*day\b|\ba\s*day\b|\beach\s*day\b|\bdaily\b|\/\s*day\b/i;
const RATE_AFTER = new RegExp(`^\\s*(?:${PER_DAY.source}|${PER_PERSON.source})`, "i");

function unitMultiplier(unit: string | undefined): number {
  if (!unit) return 1;
  const u = unit.toLowerCase();
  if (u.startsWith("cr")) return 10_000_000;
  if (u === "k") return 1_000;
  return 100_000; // lakh, lakhs, lac, lacs, l
}

/**
 * Read a money budget from free text. Units always count; bare numbers count only at
 * 5,000 or more and when not followed by days/people words; "budget N" counts from 1,000.
 * Below 5,000 a number counts only when the budget question is open (opts.askedBudget):
 * then the first number of 100 or more that is not followed by a days/people word is
 * accepted, with or without a currency prefix and with other words around it.
 * Word-only budgets return null.
 */
export function parseBudgetAmount(
  text: string,
  opts?: { askedBudget?: boolean },
): BudgetAmount | null {
  const t = typeof text === "string" ? text.trim() : "";
  if (t === "") return null;
  const basis: BudgetBasis = PER_PERSON.test(t) ? "perPerson" : "total";
  const period: BudgetPeriod = PER_DAY.test(t) ? "day" : "trip";
  CANDIDATE.lastIndex = 0;
  for (const m of t.matchAll(CANDIDATE)) {
    const prefix = m[1];
    const unit = m[3];
    const n = Number(m[2].replace(/,/g, ""));
    if (!Number.isFinite(n) || n <= 0) continue;
    const amount = Math.round(n * unitMultiplier(unit));
    if (amount <= 0) continue;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const before = t.slice(0, start);
    const after = t.slice(end);
    const raw = m[0].trim();
    if (unit) {
      return { amountInr: amount, basis, scope: "onGround", period, raw };
    }
    const nearBudget = BUDGET_BEFORE.test(before) || BUDGET_AFTER.test(after);
    if (nearBudget && amount >= 1000) return { amountInr: amount, basis, scope: "onGround", period, raw };
    if (NOT_AMOUNT_AFTER.test(after)) continue;
    if (amount >= 5000) return { amountInr: amount, basis, scope: "onGround", period, raw };
    if (amount >= 500 && RATE_AFTER.test(after)) return { amountInr: amount, basis, scope: "onGround", period, raw };
    if (opts?.askedBudget && amount >= 100) {
      return { amountInr: amount, basis, scope: "onGround", period, raw };
    }
  }
  return null;
}

export const BUDGET_BUDGET_BELOW = 1500;
export const BUDGET_MID_BELOW = 4000;

/**
 * Level from an on-ground amount, per person per day. Period "trip" divides by days
 * (and travellers unless basis is perPerson); period "day" needs no days. Undefined
 * until the needed travellers and days are known.
 */
export function budgetLevelFor(input: {
  budget: { amountInr: number; basis: BudgetBasis; period?: BudgetPeriod } | undefined;
  travellers: { adults: number; children: number } | undefined;
  durationDays: number | undefined;
}): BudgetLevelName | undefined {
  const { budget, travellers, durationDays } = input;
  if (!budget || !travellers) return undefined;
  const people = (travellers.adults ?? 0) + (travellers.children ?? 0);
  if (!(people > 0)) return undefined;
  const isDay = budget.period === "day";
  if (!isDay && !(durationDays && durationDays > 0)) return undefined;
  let perPersonPerDay = budget.amountInr;
  if (budget.basis === "total") perPersonPerDay /= people;
  if (!isDay) perPersonPerDay /= durationDays as number;
  if (!(perPersonPerDay > 0) || perPersonPerDay < BUDGET_BUDGET_BELOW) return "budget";
  if (perPersonPerDay < BUDGET_MID_BELOW) return "mid";
  return "luxury";
}
