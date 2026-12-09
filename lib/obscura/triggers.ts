/**
 * Insufficiency triggers for Obscura extraction. Pure functions over existing result shapes:
 * no I/O, no clock, never throw. Server-side only.
 */

export interface StopTriggerInput {
  kind: "sight" | "meal";
  /** Accepted web price for the Stop (any truthy value counts as accepted). */
  price?: unknown;
  /** True when the Google Places record has `hours` equal to null. */
  hoursUnlisted?: boolean;
}

export interface TravelResultTriggerInput {
  status: "ok" | "unavailable" | "paused";
  count: number;
}

/** Sight Stop with no accepted web price. Meals are never attempted (Req 3.1, 3.5, 3.8). */
export function needsPrice(s: Pick<StopTriggerInput, "kind" | "price">): boolean {
  try {
    return !!s && s.kind === "sight" && (s.price === undefined || s.price === null);
  } catch {
    return false;
  }
}

/** Sight Stop whose Google Places hours are null (Req 3.2, 3.6, 3.8). */
export function needsHours(s: Pick<StopTriggerInput, "kind" | "hoursUnlisted">): boolean {
  try {
    return !!s && s.kind === "sight" && s.hoursUnlisted === true;
  } catch {
    return false;
  }
}

function insufficient(r: TravelResultTriggerInput): boolean {
  if (!r) return false;
  if (r.status === "unavailable" || r.status === "paused") return true;
  return r.status === "ok" && !(typeof r.count === "number" && r.count > 0);
}

/** SerpApi flight query unavailable, paused or empty (Req 3.3, 3.7). */
export function needsFlightPrice(r: TravelResultTriggerInput): boolean {
  try {
    return insufficient(r);
  } catch {
    return false;
  }
}

/** SerpApi hotel query unavailable, paused or empty (Req 3.4, 3.7). */
export function needsHotelPrice(r: TravelResultTriggerInput): boolean {
  try {
    return insufficient(r);
  } catch {
    return false;
  }
}
