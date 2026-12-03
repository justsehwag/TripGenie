/**
 * Credit text helpers for the PDF photo feature. Pure module.
 */

import type { Credit } from "../pdf";

export const MAX_CREDIT_LENGTH = 120;

/**
 * Make text safe for Helvetica/WinAnsi. Mirrors the rule in lib/pdf.ts `esc`
 * (NFKD, combining marks dropped, printable ASCII only), except that characters
 * with no ASCII form become "?" instead of being dropped (Req 6.6).
 * Then truncates to MAX_CREDIT_LENGTH, ending in "..." (total exactly 120).
 */
export function sanitiseCredit(input: string): string {
  const decomposed = (input == null ? "" : String(input))
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
  let out = "";
  // Iterate by code point so an emoji becomes one "?".
  for (const ch of decomposed) {
    out += /^[\x20-\x7E]$/.test(ch) ? ch : /^[\t\r\n]$/.test(ch) ? " " : "?";
  }
  if (out.length > MAX_CREDIT_LENGTH) {
    out = out.slice(0, MAX_CREDIT_LENGTH - 3) + "...";
  }
  return out;
}

export interface CreditParts {
  /** Google: photo author attribution. Wikimedia: image author. */
  author?: string | null;
  /** Wikimedia only: licence name. Ignored for Google. */
  licence?: string | null;
}

const SOURCE_NAME = { google: "Google Maps", wikimedia: "Wikimedia Commons" } as const;
const CREDIT_PREFIX = "Photo: ";

function clean(v: string | null | undefined): string {
  return sanitiseCredit(v == null ? "" : String(v)).replace(/\s+/g, " ").trim();
}

function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 3) return s.slice(0, Math.max(0, max));
  return s.slice(0, max - 3) + "...";
}

/**
 * Build the Credit for one image (Req 6.2, 6.5, 6.6).
 *
 * Formats (the result always passes through sanitiseCredit):
 *   google,    author:            "Photo: <author> / Google Maps"
 *   google,    no author:         "Google Maps"
 *   wikimedia, author + licence:  "Photo: <author>, <licence> / Wikimedia Commons"
 *   wikimedia, only one of them:  "Photo: <author or licence> / Wikimedia Commons"
 *   wikimedia, neither:           "Wikimedia Commons"
 * Empty or whitespace-only values count as absent. Google ignores `licence`.
 *
 * When the text would exceed MAX_CREDIT_LENGTH, the " / <source>" suffix is
 * always kept; the author is shortened first (ending in "..."), then the
 * licence only if the author alone cannot absorb the overflow.
 */
export function buildCredit(source: Credit["source"], parts: CreditParts = {}): Credit {
  const name = SOURCE_NAME[source];
  const author = clean(parts?.author);
  const licence = source === "wikimedia" ? clean(parts?.licence) : "";

  if (!author && !licence) return { text: sanitiseCredit(name), source };

  const suffix = ` / ${name}`;
  const budget = MAX_CREDIT_LENGTH - CREDIT_PREFIX.length - suffix.length;

  let middle: string;
  if (author && licence) {
    const sep = ", ";
    const authorRoom = budget - sep.length - licence.length;
    if (authorRoom >= 4) {
      middle = cut(author, authorRoom) + sep + licence;
    } else {
      // Licence alone nearly fills the budget: keep a short author and cut the licence.
      middle = cut(author, 4) + sep + cut(licence, Math.max(0, budget - sep.length - Math.min(author.length, 4)));
    }
  } else {
    middle = cut(author || licence, budget);
  }
  return { text: sanitiseCredit(CREDIT_PREFIX + middle + suffix), source };
}

/**
 * Keep each distinct credit once, keyed by its sanitised text (Req 6.4).
 * First-occurrence order is preserved; the first object for a key is returned.
 */
export function dedupeCredits(credits: readonly Credit[]): Credit[] {
  const seen = new Set<string>();
  const out: Credit[] = [];
  for (const c of credits) {
    const key = sanitiseCredit(c.text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/**
 * Split credits into pages of at most `perPage` entries, in order, with no
 * entry omitted or repeated (Req 6.7). `perPage` must be a finite number >= 1
 * (fractions are floored); otherwise a RangeError is thrown, so a bad
 * capacity can never cause an endless loop.
 */
export function paginateCredits(credits: readonly Credit[], perPage: number): Credit[][] {
  const cap = Math.floor(perPage);
  if (!Number.isFinite(cap) || cap < 1) {
    throw new RangeError(`paginateCredits: perPage must be >= 1, got ${perPage}`);
  }
  const pages: Credit[][] = [];
  for (let i = 0; i < credits.length; i += cap) {
    pages.push(credits.slice(i, i + cap));
  }
  return pages;
}
