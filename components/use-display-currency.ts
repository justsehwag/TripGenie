"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { currencyForDestination } from "../lib/currency/country-currency";
import {
  effectiveChoice,
  readChoice,
  toggleChoice,
  writeChoice,
  type DisplayChoice,
} from "../lib/currency/display-currency";
import { makeFormatter, type FxContext, type MoneyFormatter } from "../lib/currency/format";

interface FxResponse {
  available?: boolean;
  date?: string;
  provider?: string;
  rates?: Record<string, number>;
}

interface Entry {
  controller: AbortController;
  promise: Promise<FxContext | null>;
  value: FxContext | null;
  settled: boolean;
  subscribers: number;
}

/** One fetch per currency for the page lifetime. A failed or aborted fetch is dropped so it can retry. */
const fxCache = new Map<string, Entry>();

function startFetch(currency: string): Entry {
  const controller = new AbortController();
  const entry: Entry = {
    controller,
    promise: Promise.resolve(null),
    value: null,
    settled: false,
    subscribers: 0,
  };
  entry.promise = (async () => {
    try {
      const res = await fetch(`/api/fx?to=${encodeURIComponent(currency)}`, {
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body = (await res.json()) as FxResponse;
      const rate = body?.rates?.[currency];
      if (
        !body?.available ||
        typeof rate !== "number" ||
        !Number.isFinite(rate) ||
        rate <= 0 ||
        typeof body.date !== "string" ||
        typeof body.provider !== "string"
      ) {
        return null;
      }
      return { currency, rate, date: body.date, provider: body.provider } as FxContext;
    } catch {
      return null;
    }
  })().then((value) => {
    entry.value = value;
    entry.settled = true;
    // Do not keep failures (or aborted fetches) cached.
    if (!value && fxCache.get(currency) === entry) fxCache.delete(currency);
    return value;
  });
  fxCache.set(currency, entry);
  return entry;
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export interface DisplayCurrency {
  formatter: MoneyFormatter;
  toggle: () => void;
  choice: DisplayChoice;
  /** Destination currency, or null for a domestic or unknown destination. */
  currency: string | null;
  fxAvailable: boolean;
  /** Approximation label (and attribution when required); null in INR mode. */
  note: string | null;
  /** True when the rate provider requires "Rates By Exchange Rate API" attribution. */
  attribution: boolean;
  provider: string | null;
  rateDate: string | null;
  /** Units of currency per 1 INR; null unless the rate is available. */
  rate: number | null;
}

export function useDisplayCurrency(destination: string): DisplayCurrency {
  const currency = useMemo(() => currencyForDestination(destination), [destination]);
  // Initial render is always INR so server and first client render match.
  const [stored, setStored] = useState<DisplayChoice | null>(null);
  const [fx, setFx] = useState<FxContext | null>(null);

  useEffect(() => {
    setStored(readChoice(storage()));
  }, []);

  useEffect(() => {
    setFx(null);
    if (!currency) return;
    let cancelled = false;
    const entry = fxCache.get(currency) ?? startFetch(currency);
    entry.subscribers += 1;
    if (entry.settled) {
      setFx(entry.value);
    } else {
      entry.promise.then((value) => {
        if (!cancelled) setFx(value);
      });
    }
    return () => {
      cancelled = true;
      entry.subscribers -= 1;
      if (entry.subscribers <= 0 && !entry.settled) {
        entry.controller.abort();
        if (fxCache.get(currency) === entry) fxCache.delete(currency);
      }
    };
  }, [currency]);

  const fxAvailable = !!currency && !!fx && fx.currency === currency;
  const choice = effectiveChoice(stored, fxAvailable);

  const formatter = useMemo(
    () => makeFormatter(choice, fxAvailable ? fx : null),
    [choice, fxAvailable, fx],
  );

  const toggle = useCallback(() => {
    const next = toggleChoice(effectiveChoice(stored, fxAvailable));
    setStored(next);
    writeChoice(storage(), next);
  }, [stored, fxAvailable]);

  const attribution = fxAvailable && /ExchangeRate-API/i.test(fx?.provider ?? "");
  const baseNote = formatter.approxLabel;
  const note = baseNote && attribution ? `${baseNote} Rates By Exchange Rate API.` : baseNote;

  return {
    formatter,
    toggle,
    choice,
    currency,
    fxAvailable,
    note,
    attribution,
    provider: fxAvailable ? fx?.provider ?? null : null,
    rateDate: fxAvailable ? fx?.date ?? null : null,
    rate: fxAvailable ? fx?.rate ?? null : null,
  };
}
