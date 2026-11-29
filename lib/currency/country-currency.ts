/**
 * Country to currency mapping for the display-only currency layer
 * (daycard-align-currency Req 6).
 *
 * Pure module. Maps a free-text destination to an ISO 4217 currency code, or
 * null when the trip is domestic (India) or the text names no known country.
 *
 * COUNTRY_CURRENCY_TABLE is a curated static list of well-known countries.
 * Source: ISO 4217 currency list (SIX Group maintenance agency).
 * Last reviewed: 2025-06. Re-check a code before adding a new one. India is
 * deliberately absent: INR is the canonical currency, so India is not
 * "international". Eurozone members are mapped to EUR.
 *
 * Aliases are lower-case, accent-free, and use single spaces, matching the
 * normalisation applied to the destination text. No alias is shared between
 * two countries.
 */

import { COUNTRY_AIRPORTS } from "../destination-airports";
import { WORLD_PLACES } from "../world-places";

export interface CountryCurrency {
  country: string;
  /** Lower-case, normalised names the country is known by. */
  aliases: string[];
  /** ISO 4217 code, three upper-case letters. */
  currency: string;
}

export const COUNTRY_CURRENCY_TABLE: readonly CountryCurrency[] = [
  // The COUNTRY_AIRPORTS countries.
  { country: "Sri Lanka", aliases: ["sri lanka", "srilanka", "ceylon"], currency: "LKR" },
  { country: "Thailand", aliases: ["thailand", "siam"], currency: "THB" },
  { country: "United Arab Emirates", aliases: ["united arab emirates", "uae", "emirates"], currency: "AED" },
  { country: "Malaysia", aliases: ["malaysia"], currency: "MYR" },
  { country: "Indonesia", aliases: ["indonesia"], currency: "IDR" },
  { country: "Singapore", aliases: ["singapore"], currency: "SGD" },
  { country: "Maldives", aliases: ["maldives"], currency: "MVR" },
  { country: "Nepal", aliases: ["nepal"], currency: "NPR" },
  { country: "Vietnam", aliases: ["vietnam", "viet nam"], currency: "VND" },
  { country: "Japan", aliases: ["japan"], currency: "JPY" },
  { country: "Australia", aliases: ["australia"], currency: "AUD" },
  { country: "South Africa", aliases: ["south africa"], currency: "ZAR" },

  // The WORLD_PLACES countries not listed above.
  { country: "Greece", aliases: ["greece"], currency: "EUR" },
  { country: "Canada", aliases: ["canada"], currency: "CAD" },
  { country: "Italy", aliases: ["italy"], currency: "EUR" },
  { country: "Peru", aliases: ["peru"], currency: "PEN" },
  { country: "New Zealand", aliases: ["new zealand"], currency: "NZD" },
  { country: "Jordan", aliases: ["jordan"], currency: "JOD" },
  { country: "France", aliases: ["france"], currency: "EUR" },
  { country: "Iceland", aliases: ["iceland"], currency: "ISK" },
  { country: "Brazil", aliases: ["brazil"], currency: "BRL" },
  { country: "Morocco", aliases: ["morocco"], currency: "MAD" },
  { country: "Switzerland", aliases: ["switzerland"], currency: "CHF" },
  { country: "USA", aliases: ["usa", "united states", "united states of america"], currency: "USD" },
  { country: "Turkey", aliases: ["turkey", "turkiye"], currency: "TRY" },
  { country: "Tanzania", aliases: ["tanzania"], currency: "TZS" },
  { country: "Argentina", aliases: ["argentina"], currency: "ARS" },

  // Major Eurozone countries.
  { country: "Germany", aliases: ["germany"], currency: "EUR" },
  { country: "Spain", aliases: ["spain"], currency: "EUR" },
  { country: "Portugal", aliases: ["portugal"], currency: "EUR" },
  { country: "Netherlands", aliases: ["netherlands", "holland"], currency: "EUR" },
  { country: "Belgium", aliases: ["belgium"], currency: "EUR" },
  { country: "Austria", aliases: ["austria"], currency: "EUR" },
  { country: "Ireland", aliases: ["ireland"], currency: "EUR" },
  { country: "Finland", aliases: ["finland"], currency: "EUR" },
  { country: "Croatia", aliases: ["croatia"], currency: "EUR" },

  // Other well-known destinations.
  { country: "United Kingdom", aliases: ["united kingdom", "uk", "great britain", "britain", "england", "scotland", "wales"], currency: "GBP" },
  { country: "China", aliases: ["china"], currency: "CNY" },
  { country: "South Korea", aliases: ["south korea"], currency: "KRW" },
  { country: "Egypt", aliases: ["egypt"], currency: "EGP" },
  { country: "Mexico", aliases: ["mexico"], currency: "MXN" },
  { country: "Sweden", aliases: ["sweden"], currency: "SEK" },
  { country: "Norway", aliases: ["norway"], currency: "NOK" },
  { country: "Denmark", aliases: ["denmark"], currency: "DKK" },
];

/** Names that mean India. They make the trip domestic, so the result is null. */
const INDIA_MARKERS: readonly string[] = ["india"];

/** Lower-case, strip accents, keep letters and digits, single spaces. */
function normalise(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface Phrase {
  phrase: string;
  /** null marks India (domestic). */
  currency: string | null;
}

const BY_COUNTRY_NAME: ReadonlyMap<string, string> = new Map(
  COUNTRY_CURRENCY_TABLE.map((c) => [normalise(c.country), c.currency]),
);

function buildPhrases(): Phrase[] {
  const out: Phrase[] = [];
  for (const m of INDIA_MARKERS) out.push({ phrase: m, currency: null });
  for (const c of COUNTRY_CURRENCY_TABLE) {
    out.push({ phrase: normalise(c.country), currency: c.currency });
    for (const a of c.aliases) out.push({ phrase: normalise(a), currency: c.currency });
  }
  // WORLD_PLACES: place name and country name carry their own currency code.
  for (const p of WORLD_PLACES) {
    out.push({ phrase: normalise(p.name), currency: p.currency });
    out.push({ phrase: normalise(p.country), currency: p.currency });
  }
  // COUNTRY_AIRPORTS aliases, mapped through the table by country name.
  for (const c of COUNTRY_AIRPORTS) {
    const cur = BY_COUNTRY_NAME.get(normalise(c.country));
    if (!cur) continue;
    for (const a of c.aliases) out.push({ phrase: normalise(a), currency: cur });
  }
  return out.filter((p) => p.phrase.length > 0);
}

const PHRASES: readonly Phrase[] = buildPhrases();

/**
 * ISO 4217 code for the destination text, or null for India, a domestic trip,
 * or text that names no known country or place. Whole-word match; when
 * several names appear, the earliest one wins (longest on a tie), so
 * "Cape Town, South Africa" gives ZAR and "Goa from Delhi" gives null.
 */
export function currencyForDestination(destination: string): string | null {
  if (typeof destination !== "string") return null;
  const text = ` ${normalise(destination)} `;
  if (text.trim().length === 0) return null;

  let best: { index: number; length: number; currency: string | null } | null = null;
  for (const p of PHRASES) {
    const index = text.indexOf(` ${p.phrase} `);
    if (index < 0) continue;
    if (
      best === null ||
      index < best.index ||
      (index === best.index && p.phrase.length > best.length)
    ) {
      best = { index, length: p.phrase.length, currency: p.currency };
    }
  }
  return best ? best.currency : null;
}
