/**
 * "Fit to budget" (chat-skip-known-fields, task 5.7). Pure and total: no network, no clock.
 *
 * When the on-ground estimate is over the user's on-ground amount, swap paid stops
 * one at a time, most expensive first, for the nearest cheaper (or free) stop that
 * the itinerary already holds on another day (within SWAP_RADIUS_KM when both have
 * coordinates). The candidate moves into the swapped-out stop's slot and leaves its
 * old day, so no place is added or repeated. The swapped-out stop leaves the trip,
 * which is the only way the estimate can go down.
 *
 * No cost is edited: every stop keeps the costInr it already has (Activity.cost).
 * Only day.total and totalCost are recomputed from the existing amounts.
 * Never touched: meals, transport and transfers, hotel check-ins, must-see pinned
 * stops (description equals PINNED_STOP_SENTENCE) and free stops.
 */
import { partyActivitiesInr, recomputeTotals } from "./itinerary-inr";
import { isPriceable } from "./cost-classifier";
import { haversineKm } from "./itinerary/geo";
import { PINNED_STOP_SENTENCE } from "./itinerary/plan-trip";
import type { Activity, Itinerary, TripDay } from "./types";

/** The estimate may be up to 110% of the amount and still count as within budget. */
export const FIT_TOLERANCE = 1.1;
/** A swap candidate must be this close to the stop it replaces when both have coordinates. */
export const SWAP_RADIUS_KM = 8;

export interface FitCandidate {
  /** Day number the stop currently sits on. */
  fromDay: number;
  activity: Activity;
}

export interface FitSwap {
  /** Day that received the candidate. */
  day: number;
  /** Day the candidate came from. */
  fromDay: number;
  removedTitle: string;
  addedTitle: string;
  /** Party amount no longer counted (per-person cost times party size, or vehicles for group cost). */
  savedInr: number;
}

export interface FitResult {
  itinerary: Itinerary;
  swaps: FitSwap[];
  estimatedInr: number;
  withinBudget: boolean;
}

export interface FitOptions {
  /** Party size used to turn per-person costs into the on-ground total. Default 1. */
  travellers?: number;
}

function travellersOf(opts?: FitOptions): number {
  const n = opts?.travellers;
  return typeof n === "number" && Number.isFinite(n) ? Math.max(1, Math.trunc(n)) : 1;
}

function costOf(a: Activity | undefined): number {
  const c = a?.cost;
  return typeof c === "number" && Number.isFinite(c) && c > 0 ? c : 0;
}

function daysOf(it: Itinerary | null | undefined): TripDay[] {
  return it && Array.isArray(it.days) ? it.days : [];
}

function stopsOf(d: TripDay | null | undefined): Activity[] {
  return d && Array.isArray(d.activities) ? d.activities : [];
}

/** On-ground estimate of the whole party: activities, meals and local transport (never stay or flights). */
export function onGroundCostOf(itinerary: Itinerary, travellers = 1): number {
  return partyActivitiesInr(itinerary, travellers);
}

function partyCost(a: Activity, n: number): number {
  return costOf(a) * (a.costBasis === "group" ? Math.ceil(n / 4) : n);
}

function isMeal(a: Activity): boolean {
  return a.category === "meal" || a.costClass === "meal";
}

function isTransport(a: Activity): boolean {
  return a.category === "transfer" || a.costClass === "local-transfer" || a.costClass === "route-transport";
}

function isCheckIn(a: Activity): boolean {
  return a.costClass === "stay-checkin" || /\bcheck[\s-]?in\b/i.test(a.title ?? "");
}

/** Must-see stops carry the fixed pinned sentence as their description. */
function isPinned(a: Activity): boolean {
  return a.description === PINNED_STOP_SENTENCE;
}

/** A stop the swap logic may move or replace: not a meal, transport, check-in or pin. */
function isMovable(a: Activity): boolean {
  if (!a || typeof a.title !== "string" || a.title.trim() === "") return false;
  if (isMeal(a) || isTransport(a) || isCheckIn(a) || isPinned(a)) return false;
  return a.costClass === undefined || isPriceable(a.costClass);
}

/** Paid, swappable stop. */
function isPaidMovable(a: Activity): boolean {
  return isMovable(a) && costOf(a) > 0;
}

/** Distinct stops already in the itinerary that may be moved (meals, check-ins, transfers and pins are left out). */
export function toFitCandidates(itinerary: Itinerary): FitCandidate[] {
  const out: FitCandidate[] = [];
  const seen = new Set<string>();
  daysOf(itinerary).forEach((d, di) => {
    const dayNo = typeof d?.day === "number" ? d.day : di + 1;
    for (const a of stopsOf(d)) {
      if (!isMovable(a)) continue;
      const key = a.placeId ?? a.title.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ fromDay: dayNo, activity: a });
    }
  });
  return out;
}

function sameStop(a: Activity, b: Activity): boolean {
  if (a.placeId && b.placeId) return a.placeId === b.placeId;
  return a.title === b.title && a.time === b.time;
}

function km(a: Activity, b: Activity): number {
  if (!a.location || !b.location) return 0;
  const d = haversineKm(a.location, b.location);
  return Number.isFinite(d) ? d : 0;
}

/**
 * Swaps paid stops for cheaper ones until the on-ground total is at most
 * FIT_TOLERANCE x onGroundInr or no useful swap remains. Returns the input
 * itinerary unchanged (same reference) when nothing was swapped.
 */
export function fitToBudget(
  itinerary: Itinerary,
  onGroundInr: number,
  candidates?: readonly FitCandidate[],
  opts?: FitOptions,
): FitResult {
  const n = travellersOf(opts);
  const before = onGroundCostOf(itinerary, n);
  const limit = typeof onGroundInr === "number" && Number.isFinite(onGroundInr) && onGroundInr > 0
    ? onGroundInr * FIT_TOLERANCE
    : Number.POSITIVE_INFINITY;
  const unchanged: FitResult = { itinerary, swaps: [], estimatedInr: before, withinBudget: before <= limit };
  if (!Number.isFinite(limit) || before <= limit) return unchanged;

  // Work on copies of the day lists; stops themselves are never mutated.
  const days = daysOf(itinerary).map((d) => ({ ...d, activities: stopsOf(d).slice() }));
  const dayNoOf = (di: number): number => (typeof days[di].day === "number" ? days[di].day : di + 1);
  const pool = (candidates ?? toFitCandidates(itinerary)).filter(
    (c) => c && c.activity && isMovable(c.activity),
  );
  const used = new Set<Activity>();
  const swaps: FitSwap[] = [];
  let total = before;

  // Most expensive paid stops first (party amount, then original order).
  const targets: Array<{ a: Activity; party: number; order: number }> = [];
  let order = 0;
  for (const d of days) for (const a of d.activities) {
    if (isPaidMovable(a)) targets.push({ a, party: partyCost(a, n), order });
    order++;
  }
  targets.sort((x, y) => y.party - x.party || x.order - y.order);

  for (const t of targets) {
    if (total <= limit) break;
    const di = days.findIndex((d) => d.activities.includes(t.a));
    if (di < 0) continue;
    const dayNo = dayNoOf(di);
    let best: { c: FitCandidate; dist: number; cost: number } | null = null;
    for (const c of pool) {
      if (used.has(c.activity) || c.fromDay === dayNo || sameStop(c.activity, t.a)) continue;
      const cost = partyCost(c.activity, n);
      if (cost >= t.party) continue;
      const dist = km(t.a, c.activity);
      if (dist > SWAP_RADIUS_KM) continue;
      if (!best || dist < best.dist || (dist === best.dist && cost < best.cost)) best = { c, dist, cost };
    }
    if (!best) continue;
    const fromIdx = days.findIndex((d, i) => dayNoOf(i) === best!.c.fromDay && d.activities.some((x) => sameStop(x, best!.c.activity)));
    if (fromIdx < 0) continue;
    const from = days[fromIdx];
    // Never empty the day the candidate leaves.
    if (from.activities.length < 2) continue;
    const moved = from.activities.find((x) => sameStop(x, best!.c.activity)) as Activity;
    const at = days[di].activities.indexOf(t.a);
    from.activities = from.activities.filter((x) => x !== moved);
    // The candidate keeps its own price; it takes the slot (time) of the stop it replaces.
    const placed: Activity = { ...moved, time: t.a.time };
    days[di].activities[at] = placed;
    used.add(best.c.activity);
    used.add(placed);
    used.add(t.a);
    total -= t.party - best.cost;
    swaps.push({
      day: dayNo,
      fromDay: best.c.fromDay,
      removedTitle: t.a.title,
      addedTitle: moved.title,
      savedInr: t.party - best.cost,
    });
  }

  if (swaps.length === 0) return unchanged;
  const next = recomputeTotals({ ...itinerary, days });
  const estimatedInr = onGroundCostOf(next, n);
  return { itinerary: next, swaps, estimatedInr, withinBudget: estimatedInr <= limit };
}
