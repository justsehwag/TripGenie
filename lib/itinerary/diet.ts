// Pure diet helpers for the places-first itinerary: which meal candidates suit a vegetarian,
// vegan or Jain traveller. No I/O. Non-veg or no diet: every function is a no-op.
//
// The diet string is whatever the chat stored (lib/extraction-grounding.ts validateDiet keeps the
// traveller's own words, up to 60 chars; the chips in components/concierge-home.tsx store
// "No preference", "Vegetarian", "Vegan", "Halal"; detectDiet keeps a regex hit such as "veg",
// "vegetarian", "vegan" or "jain"), so matching is case-insensitive and word based.

import type { PlaceCandidate } from "@/lib/providers/google-places";

export type DietKind = "vegetarian" | "vegan";

const NON_VEG_WORDS = /\bnon[\s-]*veg(?:etarian)?\b/i;
const VEGAN_WORDS = /\bvegan\b/i;
const VEG_WORDS = /\b(?:veg|vegetarian|pure[\s-]*veg|jain|sattvic|satvik|shudh|shuddh)\b/i;

/** "vegan", "vegetarian" (also veg, pure veg, Jain) or null for anything else, including non-veg. */
export function dietKind(diet: unknown): DietKind | null {
  if (typeof diet !== "string") return null;
  const t = diet.trim();
  if (t === "" || NON_VEG_WORDS.test(t)) return null;
  if (VEGAN_WORDS.test(t)) return "vegan";
  if (VEG_WORDS.test(t)) return "vegetarian";
  return null;
}

// Meat and seafood words in a place name (word-boundary matched).
const MEAT_NAME =
  /\b(?:steaks?|steak[\s-]?house|grill[\s-]?house|bbq|barbecue|barbeque|seafood|sea[\s-]food|fish|chicken|mutton|kebabs?|kababs?|shawarma|burger[\s-]?joint|meat|meats|butcher|prawns?|crabs?|lobsters?|sushi|korean[\s-]bbq|ribs|lamb|pork|bacon|non[\s-]*veg(?:etarian)?)\b/i;

// Google place types that are clearly meat or seafood led.
const MEAT_TYPES = new Set([
  "steak_house",
  "seafood_restaurant",
  "barbecue_restaurant",
  "korean_barbecue_restaurant",
  "hamburger_restaurant",
  "sushi_restaurant",
  "meat_dish_restaurant",
  "chicken_restaurant",
  "butcher_shop",
]);

const DAIRY_NAME = /\b(?:ice[\s-]?creams?|gelato|dairy|cheese|creamery|cheesecake|frozen[\s-]yogurt)\b/i;
const DAIRY_TYPES = new Set(["ice_cream_shop", "dairy_store", "cheese_shop"]);

const VEG_TYPES = new Set(["vegetarian_restaurant", "vegan_restaurant"]);

const FOODISH_TYPES = new Set([
  "restaurant",
  "food",
  "cafe",
  "bar",
  "bakery",
  "meal_takeaway",
  "meal_delivery",
  "fast_food_restaurant",
  "ice_cream_shop",
  "dairy_store",
  "cheese_shop",
  "butcher_shop",
  "steak_house",
]);

function typesOf(c: PlaceCandidate): string[] {
  const out: string[] = [];
  if (c && Array.isArray(c.types)) for (const t of c.types) if (typeof t === "string") out.push(t);
  if (c && typeof c.primaryType === "string") out.push(c.primaryType);
  return out;
}

/** True for a place that sells food or drink (so a name like "Crab Island" attraction is left alone). */
function isFoodPlace(c: PlaceCandidate): boolean {
  return typesOf(c).some((t) => FOODISH_TYPES.has(t) || t.endsWith("_restaurant"));
}

function hasVegType(c: PlaceCandidate): boolean {
  return typesOf(c).some((t) => VEG_TYPES.has(t));
}

/** Name says the place is vegetarian (veg, vegetarian, vegan, pure veg, Jain) and not "non veg". */
export function vegNamed(c: PlaceCandidate): boolean {
  const name = typeof c?.name === "string" ? c.name : "";
  if (NON_VEG_WORDS.test(name)) return false;
  return VEG_WORDS.test(name) || VEGAN_WORDS.test(name);
}

/** 2 = clearly vegetarian (name or Places type), 0 otherwise. */
export function vegScore(c: PlaceCandidate): number {
  if (!c) return 0;
  if (vegNamed(c)) return 2;
  if (hasVegType(c) && !NON_VEG_WORDS.test(typeof c.name === "string" ? c.name : "")) return 2;
  return 0;
}

/** True when the place must not be offered to this diet. */
export function unsuitableForDiet(c: PlaceCandidate, kind: DietKind | null): boolean {
  if (!kind || !c || !isFoodPlace(c)) return false;
  const name = typeof c.name === "string" ? c.name : "";
  const types = typesOf(c);
  const nonVegName = NON_VEG_WORDS.test(name);
  // A vegetarian-typed or veg-named place stays, unless its name says non-veg.
  const vegSure = !nonVegName && (hasVegType(c) || vegNamed(c));
  if (!vegSure && (MEAT_NAME.test(name) || types.some((t) => MEAT_TYPES.has(t)))) return true;
  if (nonVegName) return true;
  if (kind === "vegan" && !vegSure && (DAIRY_NAME.test(name) || types.some((t) => DAIRY_TYPES.has(t)))) return true;
  return false;
}

/**
 * Drops places unsuitable for the diet. Order is kept. No diet (or a non-veg one): the same list.
 */
export function filterForDiet<T extends PlaceCandidate>(list: readonly T[], diet: unknown): T[] {
  const kind = dietKind(diet);
  if (!kind) return list.slice();
  return list.filter((c) => !unsuitableForDiet(c, kind));
}

/**
 * Moves clearly vegetarian meal places ahead of the other meal places, in the meal slots of the
 * list only (sights keep their positions). Stable. No diet: the same order.
 */
export function promoteVegMeals<T extends PlaceCandidate>(
  list: readonly T[],
  diet: unknown,
  isMeal: (c: T) => boolean,
): T[] {
  if (!dietKind(diet)) return list.slice();
  const meals = list.filter((c) => isMeal(c));
  const sorted = meals
    .map((c, i) => ({ c, i }))
    .sort((a, b) => vegScore(b.c) - vegScore(a.c) || a.i - b.i)
    .map((x) => x.c);
  let k = 0;
  return list.map((c) => (isMeal(c) ? sorted[k++] : c));
}

/** Extra restaurant Text Search queries for a vegetarian, vegan or Jain trip. Empty otherwise. */
export function dietQueries(destination: string, diet: unknown): string[] {
  const kind = dietKind(diet);
  const dest = typeof destination === "string" ? destination.trim() : "";
  if (!kind || dest === "") return [];
  if (kind === "vegan") return [`vegan restaurants in ${dest}`, `vegetarian restaurants in ${dest}`];
  return [`vegetarian restaurants in ${dest}`, `pure veg restaurants in ${dest}`];
}

/** The hard planner rule, or null when the trip has no vegetarian-type diet. */
export function dietPlannerRule(diet: unknown): string | null {
  const kind = dietKind(diet);
  if (!kind) return null;
  const label = kind === "vegan" ? "vegan" : "vegetarian";
  return `- The traveller eats ${label} food only. Every restaurant or meal stop must suit a ${label} diet: never choose a steakhouse, seafood, BBQ, chicken, mutton, kebab, shawarma, burger or other meat-led place. If no listed restaurant suits the diet, leave the meal out instead of choosing a meat place.`;
}
