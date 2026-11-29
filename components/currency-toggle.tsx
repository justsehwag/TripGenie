"use client";

import type { DisplayCurrency } from "./use-display-currency";

export interface CurrencyToggleProps
  extends Pick<DisplayCurrency, "toggle" | "choice" | "currency" | "fxAvailable" | "note" | "attribution"> {
  /** False for a domestic trip; the toggle renders nothing. */
  international: boolean;
}

const ATTRIBUTION_SUFFIX = " Rates By Exchange Rate API.";

/** Presentational INR / destination-currency switch. State comes from useDisplayCurrency via props. */
export function CurrencyToggle({
  international,
  toggle,
  choice,
  currency,
  fxAvailable,
  note,
  attribution,
}: CurrencyToggleProps) {
  if (!international || !currency) return null;

  const showingLocal = choice === "local";
  const label = showingLocal ? "Show in INR" : `Show in ${currency}`;
  const noteText = !fxAvailable
    ? "Live exchange rate unavailable, showing INR."
    : note && attribution && note.endsWith(ATTRIBUTION_SUFFIX)
      ? note.slice(0, -ATTRIBUTION_SUFFIX.length)
      : note;

  return (
    <div className="currency-toggle">
      <button
        type="button"
        className="currency-toggle__btn"
        aria-pressed={showingLocal}
        disabled={!fxAvailable}
        onClick={toggle}
      >
        {label}
      </button>
      {noteText || (fxAvailable && attribution) ? (
        <p className="currency-toggle__note">
          {noteText}
          {fxAvailable && attribution ? (
            <>
              {noteText ? " " : null}
              <a href="https://www.exchangerate-api.com" target="_blank" rel="noopener noreferrer">
                Rates By Exchange Rate API
              </a>
              .
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

export default CurrencyToggle;
