/**
 * Must-see pinning for the trip orchestrator (popular-places-cheap-flights, task 3.1).
 *
 * Pure, total, deterministic: no I/O, no clock, no server-only imports. The
 * orchestrator (places-first-batch.ts) merges landmark search results into the
 * candidate pool, calls `planPins` once per request for the days it still has to
 * plan, hands the pins to the scheduler and the planner (`DaySpec.pinnedPlaceIds`)
 * and calls `mergePinnedIntoPlannerDays` on the planner's raw answer before it is
 * checked, so every planner attempt (first call and repair) keeps the pins.
 */
import type { PlaceCandidate } from "../providers/google-places";
import { haversineKm } from "./geo";
import { nameKey } from "./place-key";
import { rankPlaces, type ScoredPlace } from "./popularity";
import { mealKind, type DaySpec } from "./scheduler";

// Per-trip cap raised from 8 to 14: a week-long trip has more than 8 must-sees. Per-day stays 2
// so a day keeps room for the planner's own stops.
export const MAX_PINS_PER_DAY = 2;
export const MAX_PINS_PER_TRIP = 14;

/** The one neutral sentence for a pinned stop (passes the plan text rules: no price, time, URL or place name). */
export const PINNED_STOP_SENTENCE = "One of the best-known sights here, a good pick for a first visit.";

export type PinCandidate = ScoredPlace<PlaceCandidate>;

export interface PinOptions {
  maxPerDay: number;
  maxPerTrip: number;
  /** Must-see places already pinned on days planned earlier (counts toward maxPerTrip). */
  alreadyPinned?: number;
  /** True when `ordered` can be scheduled on `day`. Default: always true. */
  fits?: (day: DaySpec, ordered: PlaceCandidate[]) => boolean;
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function hasLocation(c: PlaceCandidate): boolean {
  return isCount(c?.location?.lat) && isCount(c?.location?.lng);
}

/** Pinnable: a Places candidate (id and coordinates) that is not a restaurant. */
function pinnable<T extends PinCandidate>(c: T | null | undefined): c is T {
  return !!c && typeof c.placeId === "string" && c.placeId !== "" && hasLocation(c) && !mealKind(c);
}

/** Pins allowed on one day: the per-day limit, minus one slot for the planner when the day allows more than 2 stops. */
function dayCapacity(day: DaySpec, maxPerDay: number): number {
  const max = isCount(day?.limits?.max) ? Math.floor(day.limits.max) : 0;
  if (max < 1) return 0;
  const room = max > 2 ? max - 1 : max;
  return Math.max(0, Math.min(Math.floor(maxPerDay), room));
}

/**
 * Assigns must-see places to days: earliest days first, in rank order, each
 * neighbour group on one day. A group larger than the day's capacity pins its
 * top-ranked members; the rest stay ordinary candidates. A place is pinned at
 * most once. Returns day number to pinned places (days without pins are absent).
 */
export function pinMustSeeStops<T extends PinCandidate>(
  mustSee: readonly T[],
  days: readonly DaySpec[],
  opts: PinOptions,
): Map<number, T[]> {
  const result = new Map<number, T[]>();
  try {
    const maxPerDay = isCount(opts?.maxPerDay) ? Math.max(0, Math.floor(opts.maxPerDay)) : 0;
    const maxPerTrip = isCount(opts?.maxPerTrip) ? Math.max(0, Math.floor(opts.maxPerTrip)) : 0;
    let tripLeft = maxPerTrip - Math.max(0, Math.floor(opts?.alreadyPinned ?? 0));
    const fits = opts?.fits ?? (() => true);
    const ordered = (Array.isArray(days) ? days.slice() : [])
      .filter((d) => d && isCount(d.day))
      .sort((a, b) => a.day - b.day);
    if (tripLeft <= 0 || maxPerDay <= 0 || ordered.length === 0) return result;

    // Groups in order of their best-ranked member (input is sorted by score, highest first).
    const groups: T[][] = [];
    const groupIndex = new Map<string, T[]>();
    const seen = new Set<string>();
    for (const c of Array.isArray(mustSee) ? mustSee : []) {
      if (!pinnable(c) || seen.has(c.placeId)) continue;
      seen.add(c.placeId);
      let g = groupIndex.get(c.groupId);
      if (!g) {
        g = [];
        groupIndex.set(c.groupId, g);
        groups.push(g);
      }
      g.push(c);
    }

    const room = new Map<number, number>(ordered.map((d) => [d.day, dayCapacity(d, maxPerDay)] as const));
    const left = (d: DaySpec): number => (room.get(d.day) ?? 0) - (result.get(d.day)?.length ?? 0);
    const used = new Set<string>();

    for (const members of groups) {
      if (tripLeft <= 0) break;
      const fresh = members.filter((m) => !used.has(m.placeId));
      if (fresh.length === 0) continue;
      const want = Math.min(fresh.length, maxPerDay);
      const canStart = (d: DaySpec): boolean => left(d) >= 1 && fits(d, [...(result.get(d.day) ?? []), fresh[0]]);

      // Earliest day with room for the whole (capped) group, else the earliest day with the most room.
      let target: DaySpec | null = ordered.find((d) => left(d) >= want && canStart(d)) ?? null;
      if (!target) {
        for (const d of ordered) {
          if (!canStart(d)) continue;
          if (!target || left(d) > left(target)) target = d;
        }
      }
      if (!target) continue;

      const list = result.get(target.day) ?? [];
      result.set(target.day, list);
      for (const m of fresh) {
        if (tripLeft <= 0 || left(target) <= 0) break;
        if (!fits(target, [...list, m])) continue;
        list.push(m);
        used.add(m.placeId);
        tripLeft -= 1;
      }
      if (list.length === 0) result.delete(target.day);
    }
    return result;
  } catch {
    return new Map();
  }
}

export interface PlanPinsInput {
  /** Landmarks plus day candidates, before filtering. Used to rank and to count earlier pins. */
  pool: readonly PlaceCandidate[];
  /** The filtered pool (closed, outside, used and interest filters applied). Only these can be pinned. */
  kept: readonly PlaceCandidate[];
  /** Specs of every day still to plan in the trip, this request's days included. */
  tripSpecs: readonly DaySpec[];
  /** Name keys of stops used on earlier days. */
  usedKeys: ReadonlySet<string>;
  /** Day numbers of this request. */
  batchDays: readonly number[];
  fits?: PinOptions["fits"];
}

/**
 * Whole-trip pinning for one request: rank the pool, take its must-see places,
 * pin them over every remaining day of the trip, and return the pins of this
 * request's days. Landmark results are cached, so every request sees the same
 * landmarks and gets consistent pins; earlier pins are counted from `usedKeys`.
 */
export function planPins(i: PlanPinsInput): Map<number, PinCandidate[]> {
  try {
    const ranked = rankPlaces([...(i.pool ?? [])]);
    const mustSee = ranked.filter((p) => p.mustSee);
    if (mustSee.length === 0) return new Map();
    const keptIds = new Set((i.kept ?? []).map((c) => c.placeId));
    const alreadyPinned = mustSee.filter((p) => i.usedKeys.has(nameKey(p.name))).length;
    const pins = pinMustSeeStops(
      mustSee.filter((p) => keptIds.has(p.placeId)),
      i.tripSpecs,
      { maxPerDay: MAX_PINS_PER_DAY, maxPerTrip: MAX_PINS_PER_TRIP, alreadyPinned, fits: i.fits },
    );
    const mine = new Set(i.batchDays);
    const out = new Map<number, PinCandidate[]>();
    for (const [day, list] of pins) if (mine.has(day)) out.set(day, list);
    return out;
  } catch {
    return new Map();
  }
}

// ---------------------------------------------------------------------------
// Merge into the planner's answer
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Position that adds the least walking distance; 0 when there is no usable coordinate. */
function insertIndex(stops: readonly PlaceCandidate[], c: PlaceCandidate): number {
  if (stops.length === 0 || !hasLocation(c)) return 0;
  let best = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let at = 0; at <= stops.length; at++) {
    const prev = stops[at - 1];
    const next = stops[at];
    const d = (a: PlaceCandidate | undefined, b: PlaceCandidate): number => {
      if (!a || !hasLocation(a)) return 0;
      const km = haversineKm(a.location, b.location);
      return Number.isFinite(km) ? km : 0;
    };
    const cost =
      prev && next
        ? d(prev, c) + d(c, next) - d(prev, next)
        : prev
          ? d(prev, c)
          : next
            ? d(c, next)
            : 0;
    if (cost < bestCost) {
      bestCost = cost;
      best = at;
    }
  }
  return best;
}

export interface MergeOptions {
  /** Day number to the day's maxStops (pins included). */
  maxStops?: ReadonlyMap<number, number>;
  /** True when the ordered stops can be scheduled on that day. */
  fits?: (day: number, ordered: PlaceCandidate[]) => boolean;
}

/**
 * Merges pinned stops into the planner's raw answer (PlannerOut shape) before
 * it is checked, so the first call and the repair both keep the pins. Per day:
 * planner stops that are not in `candidates`, that repeat an earlier stop of
 * the trip, or that are pinned to another day are dropped; a pinned stop the
 * planner put on its own day stays where it is; every other pinned stop is
 * inserted where it adds the least travel (the planner orders stops
 * geographically). Then the planner's last extra stops are dropped while the
 * day is over maxStops or no longer fits. Pinned places missing from
 * `candidates` are skipped. Returns `raw` untouched when it is not a plan or
 * nothing is pinned.
 */
export function mergePinnedIntoPlannerDays(
  raw: unknown,
  pinnedByDay: ReadonlyMap<number, readonly PlaceCandidate[]>,
  candidates: readonly PlaceCandidate[],
  opts?: MergeOptions,
): unknown {
  try {
    if (!isRecord(raw) || !Array.isArray(raw.days) || pinnedByDay.size === 0) return raw;
    const byId = new Map<string, PlaceCandidate>();
    for (const c of candidates) if (c && typeof c.placeId === "string") byId.set(c.placeId, c);

    const pinnedAnywhere = new Set<string>();
    const pinsOf = new Map<number, PlaceCandidate[]>();
    for (const [day, list] of pinnedByDay) {
      const ok: PlaceCandidate[] = [];
      for (const p of list) {
        const c = byId.get(p.placeId);
        if (!c || pinnedAnywhere.has(c.placeId)) continue;
        pinnedAnywhere.add(c.placeId);
        ok.push(c);
      }
      pinsOf.set(day, ok);
    }

    // A pinned stop the planner wrote anyway (on any day) keeps the planner's sentence.
    const sentenceOf = new Map<string, unknown>();
    for (const d of raw.days) {
      if (!isRecord(d) || !Array.isArray(d.stops)) continue;
      for (const s of d.stops) {
        if (isRecord(s) && typeof s.placeId === "string" && pinnedAnywhere.has(s.placeId) && !sentenceOf.has(s.placeId)) {
          sentenceOf.set(s.placeId, s.sentence);
        }
      }
    }

    const placed = new Set<string>();
    const days = raw.days.map((d: unknown) => {
      if (!isRecord(d) || !Array.isArray(d.stops)) return d;
      const dayNo = typeof d.day === "number" ? d.day : Number.NaN;
      const mine = new Set((pinsOf.get(dayNo) ?? []).map((c) => c.placeId));
      const pinnedHere = new Set<string>();
      let order: Array<Record<string, unknown>> = [];
      for (const s of d.stops) {
        if (!isRecord(s) || typeof s.placeId !== "string") continue;
        if (!byId.has(s.placeId) || placed.has(s.placeId)) continue;
        if (pinnedAnywhere.has(s.placeId)) {
          // Kept where the planner put it only on its own pinned day; elsewhere it is a duplicate.
          if (!mine.has(s.placeId)) continue;
          pinnedHere.add(s.placeId);
        }
        placed.add(s.placeId);
        order.push(s);
      }
      for (const p of pinsOf.get(dayNo) ?? []) {
        if (placed.has(p.placeId)) continue;
        placed.add(p.placeId);
        pinnedHere.add(p.placeId);
        const at = insertIndex(
          order.map((s) => byId.get(s.placeId as string) as PlaceCandidate),
          p,
        );
        const said = sentenceOf.get(p.placeId);
        const sentence = typeof said === "string" && said.trim() !== "" ? said : PINNED_STOP_SENTENCE;
        order = [...order.slice(0, at), { placeId: p.placeId, sentence }, ...order.slice(at)];
      }

      // Room for the pins: drop the planner's last extra stops past maxStops or when the day no longer fits.
      const dropLastExtra = (): boolean => {
        for (let i = order.length - 1; i >= 0; i--) {
          const id = order[i].placeId as string;
          if (pinnedHere.has(id)) continue;
          placed.delete(id);
          order = [...order.slice(0, i), ...order.slice(i + 1)];
          return true;
        }
        return false;
      };
      const max = opts?.maxStops?.get(dayNo);
      if (typeof max === "number" && Number.isFinite(max)) {
        while (order.length > max && dropLastExtra()) {
          // keep dropping
        }
      }
      if (opts?.fits && pinnedHere.size > 0) {
        const cands = (): PlaceCandidate[] => order.map((s) => byId.get(s.placeId as string) as PlaceCandidate);
        while (!opts.fits(dayNo, cands()) && dropLastExtra()) {
          // keep dropping
        }
      }
      return { ...d, stops: order };
    });
    return { ...raw, days };
  } catch {
    return raw;
  }
}
