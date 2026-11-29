// SERVER-ONLY. Do not import from a "use client" module. Display-only INR
// exchange rates for the destination-currency toggle (spec daycard-align-currency).
//
// Providers, verified with live requests on 2026-11-29 (re-check if either
// changes; the endpoints and coverage below are the source of the allow-list):
//
// 1) Frankfurter (ECB reference rates, no key).
//    - The old host api.frankfurter.app answers HTTP 301 to api.frankfurter.dev/v1,
//      so this module calls the new host directly.
//    - GET https://api.frankfurter.dev/v1/latest?base=INR&symbols=USD,EUR
//      -> {"amount":1.0,"base":"INR","date":"2026-11-27",
//          "rates":{"EUR":0.0098135,"USD":0.010753}}
//      (rates are quoted per 1 INR; `date` is the ECB publication date.)
//    - GET https://api.frankfurter.dev/v1/currencies lists 30 codes:
//      AUD BRL CAD CHF CNY CZK DKK EUR GBP HKD HUF IDR ILS INR ISK JPY KRW MXN
//      MYR NOK NZD PHP PLN RON SEK SGD THB TRY USD ZAR.
//      Not covered: AED, VND, LKR, NPR, MVR, PEN, MAD, TZS, ARS, JOD and others.
//
// 2) open.er-api.com (ExchangeRate-API "Open Access", no key).
//    - GET https://open.er-api.com/v6/latest/INR
//      -> {"result":"success","provider":"https://www.exchangerate-api.com",
//          "time_last_update_unix":<s>,"time_next_update_utc":"...",
//          "base_code":"INR","rates":{"INR":1,"AED":0.0395,"VND":280.2,...}}
//      (about 160 codes; rates are per 1 INR; updates once a day.)
//    - Docs (https://www.exchangerate-api.com/docs/free): caching is allowed,
//      redistribution is not, ATTRIBUTION IS REQUIRED ("Rates By Exchange Rate
//      API" linking to https://www.exchangerate-api.com), and the endpoint is
//      rate limited (HTTP 429 for about 20 minutes). The 12 h cache below keeps
//      the request rate far under the "once per hour" guidance. The terms page
//      (https://www.exchangerate-api.com/terms) returned no readable text when
//      fetched, so the attribution rule comes from the docs page only. The UI
//      shows the provider name returned here ("ExchangeRate-API") in the label.
//
// Provider choice per currency: Frankfurter for its 29 non-INR codes, then
// open.er-api.com for the rest, and also as a fallback when Frankfurter fails.
// A result is available only when EVERY requested symbol has a finite rate > 0.
// Nothing is invented: any failure returns { available: false }.

export interface FxResult {
  available: boolean;
  base?: "INR";
  date?: string;
  provider?: string;
  rates?: Record<string, number>;
}

type FetchLike = typeof fetch;

const FRANKFURTER_URL = "https://api.frankfurter.dev/v1/latest";
const ER_URL = "https://open.er-api.com/v6/latest/INR";
const FRANKFURTER_NAME = "Frankfurter (ECB)";
const ER_NAME = "ExchangeRate-API";
const TIMEOUT_MS = 4000;
const TTL_MS = 12 * 60 * 60 * 1000;
const REVALIDATE_SECONDS = 43200;
const MAX_SYMBOLS = 5;

/** Frankfurter's supported currencies, minus INR (the base). Checked 2026-11-29. */
const FRANKFURTER_CODES: readonly string[] = [
  "AUD", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP", "HKD",
  "HUF", "IDR", "ILS", "ISK", "JPY", "KRW", "MXN", "MYR", "NOK", "NZD",
  "PHP", "PLN", "RON", "SEK", "SGD", "THB", "TRY", "USD", "ZAR",
];

/** Extra codes served by open.er-api.com (all present in its INR response on 2026-11-29). */
const ER_ONLY_CODES: readonly string[] = [
  "AED", "ARS", "BDT", "BHD", "BTN", "CLP", "COP", "CRC", "DOP", "EGP",
  "FJD", "GEL", "JOD", "KES", "KHR", "KWD", "KZT", "LAK", "LKR", "MAD",
  "MMK", "MUR", "MVR", "NPR", "OMR", "PEN", "PKR", "QAR", "SAR", "SCR",
  "TWD", "TZS", "UAH", "UYU", "UZS", "VND", "XPF",
];

const FRANKFURTER_SET: ReadonlySet<string> = new Set(FRANKFURTER_CODES);

/** Allow-list of display currencies the route and service accept. */
export const FX_ALLOWED: ReadonlySet<string> = new Set([...FRANKFURTER_CODES, ...ER_ONLY_CODES]);

const CODE_RE = /^[A-Z]{3}$/;

/** Validate the raw `to` query value. Returns de-duplicated codes, or null when invalid. */
export function parseToParam(raw: string | null): string[] | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const parts = raw.split(",");
  if (parts.length > MAX_SYMBOLS) return null;
  for (const p of parts) {
    if (!CODE_RE.test(p) || !FX_ALLOWED.has(p)) return null;
  }
  return Array.from(new Set(parts));
}

function validRate(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

interface ProviderRates {
  rates: Record<string, number>;
  date: string;
  provider: string;
}

async function getJson(url: string, fetchImpl: FetchLike): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const init = {
      signal: controller.signal,
      headers: { Accept: "application/json" },
      next: { revalidate: REVALIDATE_SECONDS },
    } as RequestInit;
    const res = await fetchImpl(url, init);
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isoDate(ms: number): string | null {
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

async function fromFrankfurter(
  symbols: string[],
  fetchImpl: FetchLike,
): Promise<ProviderRates | null> {
  if (symbols.length === 0) return null;
  const url = `${FRANKFURTER_URL}?base=INR&symbols=${symbols.join(",")}`;
  const body = (await getJson(url, fetchImpl)) as
    | { base?: unknown; date?: unknown; rates?: Record<string, unknown> }
    | null;
  if (!body || typeof body !== "object" || !body.rates || typeof body.rates !== "object") return null;
  if (body.base !== "INR" || typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return null;
  const rates: Record<string, number> = {};
  for (const s of symbols) {
    const r = body.rates[s];
    if (validRate(r)) rates[s] = r;
  }
  if (Object.keys(rates).length === 0) return null;
  return { rates, date: body.date, provider: FRANKFURTER_NAME };
}

async function fromEr(
  symbols: string[],
  fetchImpl: FetchLike,
  nowMs: number,
): Promise<ProviderRates | null> {
  if (symbols.length === 0) return null;
  const body = (await getJson(ER_URL, fetchImpl)) as
    | { result?: unknown; base_code?: unknown; time_last_update_unix?: unknown; rates?: Record<string, unknown> }
    | null;
  if (!body || typeof body !== "object" || body.result !== "success") return null;
  if (body.base_code !== "INR" || !body.rates || typeof body.rates !== "object") return null;
  const rates: Record<string, number> = {};
  for (const s of symbols) {
    const r = body.rates[s];
    if (validRate(r)) rates[s] = r;
  }
  if (Object.keys(rates).length === 0) return null;
  const unix = body.time_last_update_unix;
  const date =
    (typeof unix === "number" ? isoDate(unix * 1000) : null) ?? isoDate(nowMs) ?? "";
  if (!date) return null;
  return { rates, date, provider: ER_NAME };
}

interface CacheEntry {
  at: number;
  result: FxResult;
}
const cache = new Map<string, CacheEntry>();

/** Clear the in-memory cache (tests). */
export function clearFxCache(): void {
  cache.clear();
}

/**
 * Fetch INR -> symbol rates. Never throws. `available: true` only when every
 * requested symbol has a finite rate greater than 0.
 */
export async function getRates(
  symbols: string[],
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now,
): Promise<FxResult> {
  try {
    const wanted = Array.isArray(symbols)
      ? Array.from(new Set(symbols)).filter((s) => typeof s === "string")
      : [];
    if (
      wanted.length === 0 ||
      wanted.length > MAX_SYMBOLS ||
      !wanted.every((s) => CODE_RE.test(s) && FX_ALLOWED.has(s))
    ) {
      return { available: false };
    }
    const key = [...wanted].sort().join(",");
    const nowMs = now();
    const hit = cache.get(key);
    if (hit && nowMs - hit.at >= 0 && nowMs - hit.at < TTL_MS) return hit.result;

    const primary = wanted.filter((s) => FRANKFURTER_SET.has(s));
    const secondary = wanted.filter((s) => !FRANKFURTER_SET.has(s));

    const [frank, er1] = await Promise.all([
      fromFrankfurter(primary, fetchImpl),
      fromEr(secondary, fetchImpl, nowMs),
    ]);

    const rates: Record<string, number> = { ...(frank?.rates ?? {}), ...(er1?.rates ?? {}) };
    const providers = new Set<string>();
    if (frank) providers.add(frank.provider);
    if (er1) providers.add(er1.provider);
    let date = frank?.date ?? er1?.date;

    // Fallback: any Frankfurter-covered symbol still missing comes from open.er-api.com.
    const missing = wanted.filter((s) => !(s in rates));
    if (missing.length > 0) {
      const er2 = await fromEr(missing, fetchImpl, nowMs);
      if (er2) {
        Object.assign(rates, er2.rates);
        providers.add(er2.provider);
        date = date ?? er2.date;
      }
    }

    if (!date || !wanted.every((s) => validRate(rates[s]))) return { available: false };

    const ordered: Record<string, number> = {};
    for (const s of wanted) ordered[s] = rates[s];
    const result: FxResult = {
      available: true,
      base: "INR",
      date,
      provider: Array.from(providers).join(" + "),
      rates: ordered,
    };
    cache.set(key, { at: nowMs, result });
    return result;
  } catch {
    return { available: false };
  }
}
