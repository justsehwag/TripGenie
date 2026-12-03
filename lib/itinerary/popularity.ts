/**
 * Popularity scoring, must-see detection, dedupe and neighbour grouping.
 * Pure module: no network, no imports. Safe for client and server.
 *
 * Works on any object shaped like PlaceCandidate (lib/providers/google-places.ts):
 * `placeId`, `rating`, `userRatingCount` (number | null) and `location: {lat, lng}`.
 * Flat `lat` / `lng` fields are also accepted.
 */

export const MUST_SEE_MIN_REVIEWS = 500;
export const BUCKET_HIGH_MIN = 10;
export const BUCKET_MEDIUM_MIN = 6;
export const NEIGHBOUR_RADIUS_METERS = 600;

export interface PopularityInput {
  placeId: string;
  rating?: number | null;
  userRatingCount?: number | null;
  location?: { lat: number; lng: number } | null;
  lat?: number;
  lng?: number;
}

export type PopularityBucket = "high" | "medium" | "low";

export type ScoredPlace<T extends PopularityInput = PopularityInput> = T & {
  popularityScore: number;
  popularityBucket: PopularityBucket;
  mustSee: boolean;
  groupId: string;
};

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** rating x log10(userRatingCount + 1); 0 when either value is missing/invalid. */
export function scorePlace(place: PopularityInput): number {
  const { rating, userRatingCount } = place;
  if (!finite(rating) || !finite(userRatingCount) || userRatingCount < 0) return 0;
  const s = rating * Math.log10(userRatingCount + 1);
  return Number.isFinite(s) ? s : 0;
}

export function bucketFor(score: number): PopularityBucket {
  if (score >= BUCKET_HIGH_MIN) return "high";
  if (score >= BUCKET_MEDIUM_MIN) return "medium";
  return "low";
}

export function isMustSee(place: PopularityInput): boolean {
  return finite(place.userRatingCount) && place.userRatingCount >= MUST_SEE_MIN_REVIEWS;
}

/** First occurrence of each placeId wins; order preserved. */
export function dedupeByPlaceId<T extends PopularityInput>(places: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const p of places) {
    if (seen.has(p.placeId)) continue;
    seen.add(p.placeId);
    out.push(p);
  }
  return out;
}

function coords(p: PopularityInput): { lat: number; lng: number } | null {
  const lat = p.location?.lat ?? p.lat;
  const lng = p.location?.lng ?? p.lng;
  return finite(lat) && finite(lng) ? { lat, lng } : null;
}

function haversineMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Assigns groupId. A place joins the first existing group in which every member is
 * within radiusMeters (so any two places sharing a group are at most radiusMeters apart).
 * Places without coordinates get their own group. Input order is preserved.
 */
export function groupNeighbours<T extends PopularityInput & { groupId?: string }>(
  places: T[],
  radiusMeters: number = NEIGHBOUR_RADIUS_METERS,
): (T & { groupId: string })[] {
  const groups: { id: string; members: { lat: number; lng: number }[] }[] = [];
  return places.map((p, i) => {
    const c = coords(p);
    if (!c) return { ...p, groupId: `solo-${i}-${p.placeId}` };
    let target = groups.find((g) =>
      g.members.every((m) => haversineMeters(m, c) <= radiusMeters),
    );
    if (!target) {
      target = { id: `g${groups.length}`, members: [] };
      groups.push(target);
    }
    target.members.push(c);
    return { ...p, groupId: target.id };
  });
}

/** dedupe -> score -> bucket -> mustSee -> group -> sort by score desc (stable). */
export function rankPlaces<T extends PopularityInput>(places: T[]): ScoredPlace<T>[] {
  const scored = dedupeByPlaceId(places).map((p) => {
    const popularityScore = scorePlace(p);
    return {
      ...p,
      popularityScore,
      popularityBucket: bucketFor(popularityScore),
      mustSee: isMustSee(p),
    };
  });
  scored.sort((a, b) => b.popularityScore - a.popularityScore);
  return groupNeighbours(scored) as ScoredPlace<T>[];
}
