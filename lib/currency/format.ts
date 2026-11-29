/**
 * Pure display-only money formatting. INR stays the canonical currency; local
 * amounts are approximate conversions computed once from the INR value.
 * No React, Next or network imports.
 */
import { formatInr } from "../itinerary-inr";

export interface FxContext {
  /** Three-letter ISO 4217 code, upper case. */
  currency: string;
  /** Units of `currency` per 1 INR. Must be finite and > 0. */
  rate: number;
  /** Rate date as reported by the provider (e.g. "2025-06-02"). */
  date: string;
  /** Provider name shown in the label (e.g. "ECB"). */
  provider: string;
}

export interface MoneyFormatter {
  mode: "inr" | "local";
  money(inr: number, kind?: "unit" | "total"): string;
  range(lowInr: number, highInr: number, kind?: "unit" | "total"): string;
  /** "≈ ... converted at <provider> rate of <date>", or null in INR mode. */
  approxLabel: string | null;
}

/** Currencies with no minor unit in common use. */
export const ZERO_DECIMAL: ReadonlySet<string> = new Set([
  "JPY",
  "KRW",
  "VND",
  "IDR",
  "CLP",
  "ISK",
  "HUF",
  "UGX",
  "PYG",
  "XOF",
  "XAF",
  "XPF",
]);

/** INR to local, unrounded. */
export function toLocal(inr: number, rate: number): number {
  return inr * rate;
}

/** Local to INR, rounded to a whole rupee. */
export function localToInr(amount: number, rate: number): number {
  return Math.round(amount / rate);
}

function safeInr(n: number): number {
  return typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;
}

function validFx(fx: FxContext | null): fx is FxContext {
  return (
    !!fx &&
    typeof fx.currency === "string" &&
    /^[A-Z]{3}$/.test(fx.currency) &&
    typeof fx.rate === "number" &&
    Number.isFinite(fx.rate) &&
    fx.rate > 0
  );
}

const inrFormatter: MoneyFormatter = {
  mode: "inr",
  money: (inr) => formatInr(inr),
  range(lowInr, highInr) {
    const lo = Math.max(0, Math.round(safeInr(lowInr)));
    const hi = Math.max(lo, Math.round(safeInr(highInr)));
    if (lo === hi) return formatInr(lo);
    return `${formatInr(lo)} - ${formatInr(hi).replace(/^INR\s*/, "")}`;
  },
  approxLabel: null,
};

function digitsFor(currency: string, kind: "unit" | "total"): number {
  return kind === "total" || ZERO_DECIMAL.has(currency) ? 0 : 2;
}

function localNumber(fx: FxContext, inr: number, kind: "unit" | "total"): string {
  const digits = digitsFor(fx.currency, kind);
  const factor = 10 ** digits;
  // Single multiplication; round only the final value.
  const value = Math.round(toLocal(safeInr(inr), fx.rate) * factor) / factor;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: fx.currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(value);
  } catch {
    return `${fx.currency} ${value.toFixed(digits)}`;
  }
}

/**
 * `"inr"` returns the existing INR strings unchanged. `"local"` needs a valid
 * FxContext; without one it falls back to INR rather than inventing a rate.
 */
export function makeFormatter(choice: "inr" | "local", fx: FxContext | null): MoneyFormatter {
  if (choice !== "local" || !validFx(fx)) return inrFormatter;
  const ctx = fx;
  return {
    mode: "local",
    money: (inr, kind = "unit") => `≈ ${localNumber(ctx, inr, kind)}`,
    range(lowInr, highInr, kind = "unit") {
      const lo = safeInr(lowInr);
      const hi = Math.max(lo, safeInr(highInr));
      const a = localNumber(ctx, lo, kind);
      const b = localNumber(ctx, hi, kind);
      return a === b ? `≈ ${a}` : `≈ ${a} - ${b}`;
    },
    approxLabel: `≈ Amounts in ${ctx.currency} are approximate, converted at ${ctx.provider} rate of ${ctx.date}.`,
  };
}
