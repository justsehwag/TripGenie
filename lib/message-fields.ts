// Pure, client-safe reader for every trip field a chat message states, whichever
// question is open. No AWS or server imports. Spec: chat-skip-known-fields.
import type { TripContext } from "./types";
import { durationFromText } from "./date-intake";
import { parseBudgetAmount } from "./budget-amount";
import { parseParty } from "./party-parse";

export interface KnownFields {
  fields: Partial<TripContext>;
  /** Vague values offered for confirmation; never stored as answers. */
  suggested: {
    durationDays?: number;
    travellers?: { adults: number; children: number };
  };
}

const FILLER = new Set([
  "hi", "hey", "hello", "yo", "hiya", "namaste", "ok", "okay", "yes", "no",
  "yeah", "yep", "nope", "sure", "thanks", "please", "help", "start", "hmm",
  "idk", "none", "na", "test", "what", "who",
]);

/** Words that end a place name read after "to" / "from" / "visiting". */
const PLACE_STOP = new Set([
  "with", "for", "in", "on", "during", "from", "and", "next", "this", "by", "at",
  "to", "a", "an", "my", "our", "about", "around", "budget", "solo", "alone",
  "as", "via", "but", "so", "while", "over", "under", "after", "before",
  "till", "until", "within", "because", "if", "when", "we", "i", "me",
]);

/** Words that are not part of a place when reading backwards from "trip". */
const BACK_STOP = new Set([
  "a", "an", "the", "my", "our", "short", "quick", "long", "weekend", "week",
  "planning", "plan", "this", "next", "family", "solo", "group", "friends",
  "road", "day", "days", "one", "two", "three", "honeymoon", "beach", "budget",
  "cheap", "luxury", "relaxing", "dream", "great", "fun", "nice", "first",
  "last", "want", "need", "have", "for", "to", "with", "in", "on", "of", "and",
  "go", "going", "take", "book", "looking", "like", "i", "we", "me", "us",
]);

const WORD = /^[A-Za-z][A-Za-z.'-]*$/;

function titleCase(words: string[]): string {
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ").slice(0, 60);
}

function usablePlace(words: string[]): string | null {
  if (words.length === 0) return null;
  const joined = words.join(" ");
  if (joined.length < 2) return null;
  if (words.some((w) => FILLER.has(w.toLowerCase())) && words.length === 1) return null;
  if (!/[aeiou]/i.test(joined)) return null;
  return titleCase(words);
}

/** Read 1-3 capitalisable words from the start of `rest`, stopping at PLACE_STOP. */
function takePlace(rest: string): { place: string | null; next: string } {
  const tokens = rest.trim().split(/\s+/).filter((t) => t !== "");
  let i = 0;
  if (tokens[0] && tokens[0].toLowerCase() === "the") i = 1;
  const words: string[] = [];
  for (; i < tokens.length && words.length < 3; i += 1) {
    const raw = tokens[i];
    const punct = /[,.;:!?]$/.test(raw);
    const clean = raw.replace(/[,.;:!?]+$/, "");
    if (!clean || !WORD.test(clean) || PLACE_STOP.has(clean.toLowerCase())) break;
    words.push(clean);
    if (punct) { i += 1; break; }
  }
  const next = (tokens[i] ?? "").replace(/[,.;:!?]+$/, "").toLowerCase();
  return { place: usablePlace(words), next };
}

const DEST_VERB =
  /\b(?:trip|travell?ing|travel|go|going|visit(?:ing)?|head(?:ing)?|fly(?:ing)?|plan(?:ning)?|holiday|vacation)\b[^.,;]*?\bto\s+(.*)$/i;
const VISIT = /\b(?:visit(?:ing)?|explor(?:e|ing))\s+(.*)$/i;
const ORIGIN = /\b(?:flying out of|out of|leaving from|leaving|starting from|from)\s+(.*)$/i;

function destinationFrom(text: string): string | null {
  const m = text.match(DEST_VERB);
  if (m) {
    const { place } = takePlace(m[1]);
    if (place) return place;
  }
  const v = text.match(VISIT);
  if (v) {
    const { place } = takePlace(v[1]);
    if (place) return place;
  }
  // "Bali trip", "Goa holiday"
  const tokens = text.split(/\s+/).map((t) => t.replace(/[,.;:!?]+$/, ""));
  const idx = tokens.findIndex((t) => /^(?:trip|holiday|vacation)$/i.test(t));
  if (idx > 0) {
    const words: string[] = [];
    for (let j = idx - 1; j >= 0 && words.length < 3; j -= 1) {
      const t = tokens[j];
      if (!WORD.test(t) || BACK_STOP.has(t.toLowerCase())) break;
      words.unshift(t);
    }
    return usablePlace(words);
  }
  return null;
}

function originFrom(text: string): string | null {
  const m = text.match(ORIGIN);
  if (!m) return null;
  const { place, next } = takePlace(m[1]);
  // "from X to Y" is an explicit route handled by parseRoute.
  if (!place || next === "to") return null;
  return place;
}

function partyFrom(lower: string): {
  fixed?: { adults: number; children: number };
  suggested?: { adults: number; children: number };
} {
  const adultsM = lower.match(/(\d{1,2})\s*adults?\b/);
  const childM = lower.match(/(\d{1,2})\s*(?:child|children|kids?|infants?)\b/);
  if (adultsM || childM) {
    const adults = adultsM ? Number(adultsM[1]) : 0;
    if (adults >= 1) return { fixed: { adults, children: childM ? Number(childM[1]) : 0 } };
  }
  // Explicit counts, role words and self ("3 kids and 1 father"); friends/group stay suggested below.
  const parsed = parseParty(lower);
  if (parsed) return { fixed: parsed };
  if (/\bsolo\b|\bjust me\b|\bmyself\b|\balone\b|\bby myself\b/.test(lower)) return { fixed: { adults: 1, children: 0 } };
  const count = lower.match(/\b(\d{1,2})\s*(?:people|persons|pax|travell?ers|friends)\b/);
  if (count && Number(count[1]) >= 1) return { fixed: { adults: Number(count[1]), children: 0 } };
  if (/\bcouple\b|\bpartner\b|\bwife\b|\bhusband\b|\bhoneymoon\b|\btwo of us\b/.test(lower)) {
    return { fixed: { adults: 2, children: 0 } };
  }
  if (/\bfamily\b/.test(lower)) return { fixed: { adults: 4, children: 0 } };
  if (/\bfriends\b|\bgroup\b|\bbuddies\b|\bgang\b/.test(lower)) return { suggested: { adults: 4, children: 0 } };
  return {};
}

function vagueDuration(lower: string): number | null {
  if (/\blong weekend\b/.test(lower)) return 4;
  if (/\bweekend\b/.test(lower)) return 3;
  if (/\b(?:short|quick)\s+(?:trip|break|getaway|holiday|vacation)\b/.test(lower)) return 4;
  return null;
}

/** Strip trailing companion/time phrases: "Bali with friends" -> "Bali". */
export function stripTrailingPhrases(text: string): string {
  return text.replace(/\s+(?:with|for|in|on|during|next|this|by|at)\b.*$/i, "").trim();
}

/**
 * True when the text is a sentence rather than a bare place name: more than three
 * words, or it contains trip/travel/going/visit/with/for/friends/from/to.
 */
export function isSentenceLike(text: string): boolean {
  const t = typeof text === "string" ? text.trim() : "";
  if (t === "") return false;
  if (t.split(/\s+/).length > 3) return true;
  return /\b(?:trip|travel|travelling|traveling|going|visit|visiting|with|for|friends|from|to)\b/i.test(t);
}

/**
 * Read every field a message states. Pure. Money budgets come from parseBudgetAmount.
 */
export function extractKnownFields(text: string): KnownFields {
  const fields: Partial<TripContext> = {};
  const suggested: KnownFields["suggested"] = {};
  const t = typeof text === "string" ? text.trim() : "";
  if (t === "") return { fields, suggested };
  const lower = t.toLowerCase();

  const destination = destinationFrom(t);
  if (destination) fields.destination = destination;
  const origin = originFrom(t);
  if (origin && origin !== destination) fields.origin = origin;

  const days = durationFromText(t);
  if (days !== null && Number.isFinite(days)) {
    const n = Math.trunc(days);
    if (n >= 1 && n <= 30) fields.durationDays = n;
  } else if (/\b(?:a|one|1)[- ]?week(?:[- ]?long)?\b/.test(lower)) {
    fields.durationDays = 7;
  } else {
    const v = vagueDuration(lower);
    if (v !== null) suggested.durationDays = v;
  }

  const party = partyFrom(lower);
  if (party.fixed) fields.travellers = party.fixed;
  else if (party.suggested) suggested.travellers = party.suggested;

  // "budget" counts as a level word only when no amount follows or precedes it.
  const amountAfter = /\bbudget\b\s*(?:of|is|around|about|:)?\s*(?:rs\.?|inr|₹)?\s*\d/.test(lower);
  const amountBefore = /\d\s*(?:lakhs?|lacs?|l|k|crores?|cr)?\s*budget\b/.test(lower);
  if (/\b(?:cheap|economical)\b/.test(lower) || (/\bbudget\b/.test(lower) && !amountAfter && !amountBefore)) {
    fields.budgetLevel = "budget";
  } else if (/\bluxury\b|\bluxurious\b/.test(lower)) fields.budgetLevel = "luxury";
  else if (/\bmid[- ]?range\b/.test(lower)) fields.budgetLevel = "mid";

  if (/\brelax(?:ed|ing)?\b|\bslow\b|\bchill\b|\bleisurely\b/.test(lower)) fields.pace = "relaxed";
  else if (/\bpacked\b|\bfast[- ]paced\b|\bbusy\b|\bintense\b/.test(lower)) fields.pace = "packed";
  else if (/\bbalanced\b/.test(lower)) fields.pace = "balanced";

  const diet = t.match(/\b(?:vegetarian|vegan|jain|halal|kosher|gluten[- ]free|eggetarian|pescatarian)\b/i);
  if (diet) fields.diet = diet[0];

  const budget = parseBudgetAmount(t);
  if (budget) fields.budget = budget;

  return { fields, suggested };
}
