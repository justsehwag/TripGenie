/**
 * PDF image load plan (pure: no DOM, no network, no resolution of its own).
 * Requirements: 1.6, 1.8, 5.3, 5.4, 9.1, 9.2, 9.3, 9.4, 9.5, 10.12.
 *
 * Reads the references the itinerary UI already rendered and describes where
 * each PDF image should come from. Planned Places URLs are built with the same
 * helper and widths as the app (header w=1280, stop thumb w=160), so they match
 * the app's URLs byte for byte and the browser cache can serve them.
 *
 * Entry cap (MAX_PLAN_ENTRIES = 40, counting hero + stay + headers + stops):
 * entries are kept in this priority order until the cap is reached:
 *   1. hero, 2. stay, 3. day headers in day order, 4. stop thumbnails day by
 *   day (itinerary order within a day). When there are more days than fit, the
 *   latest days lose their stop thumbnails first, then (only if headers alone
 *   exceed the remaining room) the headers of the latest days.
 */

import type { Activity, TripDay } from "../types";
import type { SizeClass } from "../wiki-image-policy";
import { chooseDayMedia, selectSlides } from "../itinerary/carousel";
import { pickDayHeroes } from "../itinerary/hero";
import { isValidPhotoRef } from "../itinerary/maps-link";
import { buildPlacePhotoUrl } from "./sources";
import { requestWidth } from "./sizing";

export type ResolvedUrl = { url: string; srcset?: string };

export type PhotoSource =
  | {
      kind: "places";
      ref: string;
      /** Same-origin URL exactly as the app renders it (buildPlacePhotoUrl + app width). */
      url: string;
      /** Preferred credit (Activity.photoAttribution) when this is the stop's photos[0]. */
      attribution?: string;
    }
  | { kind: "resolved-url"; url: string; srcset?: string }
  | { kind: "destination"; query: string; slot: number; size: SizeClass };

export interface LoadPlan {
  hero?: PhotoSource;
  days: Array<{
    day: number;
    header?: PhotoSource;
    stops: Array<{ activityIndex: number; source: PhotoSource }>;
  }>;
  stay?: PhotoSource;
}

export const MAX_STOP_THUMBS_PER_DAY = 3;
export const MAX_PLAN_ENTRIES = 40;
/** Widths the app renders these slots at (components/itinerary-parts.tsx, day-carousel.tsx). */
export const APP_HEADER_WIDTH = 1280;
export const APP_THUMB_WIDTH = 160;

export interface BuildLoadPlanInput {
  days: TripDay[];
  heroQuery: string;
  /** Hero slot, as passed to useDestinationImage. Default 0. */
  heroSlot?: number;
  /** SizeClass as passed to useDestinationImage. Default "card" (its default). */
  heroSize?: SizeClass;
  /** Hero URL already resolved this session (no extra /api/image call). */
  resolvedHeroUrl?: ResolvedUrl;
  /** Hotel image the app shows, if any. */
  stayImageUrl?: ResolvedUrl;
  /** /api/image images the app shows for a day with no Places photo, keyed by TripDay.day. */
  resolvedDayHeaderUrls?: ReadonlyMap<number, ResolvedUrl>;
  /** /api/image images the app shows for a stop with no Places photo, keyed `${day}:${activityIndex}`. */
  resolvedStopUrls?: ReadonlyMap<string, ResolvedUrl>;
}

function placesSource(ref: string, appWidth: number, attribution?: string): PhotoSource {
  const url = buildPlacePhotoUrl(ref, requestWidth(appWidth === APP_THUMB_WIDTH ? "thumbnail" : "dayHeader", appWidth));
  return {
    kind: "places",
    ref,
    url,
    ...(attribution ? { attribution } : {}),
  };
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/** Stop thumbnail ref: photoRef, else photos[0]. */
function stopRef(a: Activity): string | null {
  if (isValidPhotoRef(a.photoRef)) return a.photoRef;
  const first: unknown = Array.isArray(a.photos) ? a.photos[0] : undefined;
  return isValidPhotoRef(first) ? first : null;
}

/** Credit applies only to the stop's own first photo. */
function creditFor(a: Activity, ref: string): string | undefined {
  if (!nonEmpty(a.photoAttribution)) return undefined;
  const first: unknown = Array.isArray(a.photos) ? a.photos[0] : undefined;
  return ref === a.photoRef || ref === first ? a.photoAttribution : undefined;
}

function creditForRef(activities: readonly Activity[], ref: string): string | undefined {
  for (const a of activities) {
    if (!a || typeof a !== "object") continue;
    const c = creditFor(a, ref);
    if (c) return c;
  }
  return undefined;
}

function resolvedSource(r: ResolvedUrl): PhotoSource {
  return { kind: "resolved-url", url: r.url, ...(r.srcset ? { srcset: r.srcset } : {}) };
}

function usable(r: ResolvedUrl | undefined): r is ResolvedUrl {
  return !!r && nonEmpty(r.url);
}

export function buildLoadPlan(input: BuildLoadPlanInput): LoadPlan {
  const days = Array.isArray(input.days) ? input.days : [];
  const heroes = pickDayHeroes(days);

  const plan: LoadPlan = { days: [] };

  // Hero: reuse the session-resolved URL, else the same /api/image request shape.
  if (usable(input.resolvedHeroUrl)) {
    plan.hero = resolvedSource(input.resolvedHeroUrl);
  } else if (nonEmpty(input.heroQuery)) {
    plan.hero = {
      kind: "destination",
      query: input.heroQuery,
      slot: input.heroSlot ?? 0,
      size: input.heroSize ?? "card",
    };
  }

  if (usable(input.stayImageUrl)) plan.stay = resolvedSource(input.stayImageUrl);

  // Per-day candidates (uncapped, except 3 thumbs per day).
  for (const day of days) {
    if (!day || typeof day !== "object" || typeof day.day !== "number") continue;
    const activities: Activity[] = Array.isArray(day.activities) ? day.activities : [];

    // Stops: photoRef else photos[0]; else the caller's already-rendered /api/image image.
    const stops: Array<{ activityIndex: number; source: PhotoSource }> = [];
    let firstPhotographed: { ref: string; credit?: string } | null = null;
    for (let i = 0; i < activities.length; i++) {
      const a = activities[i];
      if (!a || typeof a !== "object") continue;
      const ref = stopRef(a);
      if (ref) {
        const credit = creditFor(a, ref);
        if (!firstPhotographed) firstPhotographed = { ref, credit };
        if (stops.length < MAX_STOP_THUMBS_PER_DAY) {
          stops.push({ activityIndex: i, source: placesSource(ref, APP_THUMB_WIDTH, credit) });
        }
        continue;
      }
      const r = input.resolvedStopUrls?.get(`${day.day}:${i}`);
      if (usable(r) && stops.length < MAX_STOP_THUMBS_PER_DAY) {
        stops.push({ activityIndex: i, source: resolvedSource(r) });
      }
    }

    // Header: hero.photoRef, else carousel's first slide, else first photographed stop,
    // else the caller's /api/image day image.
    let header: PhotoSource | undefined;
    const hero = heroes.get(day.day);
    if (hero && isValidPhotoRef(hero.photoRef)) {
      header = placesSource(hero.photoRef, APP_HEADER_WIDTH, creditForRef(activities, hero.photoRef));
    } else if (chooseDayMedia(activities) === "carousel") {
      const slide = selectSlides(activities)[0];
      if (slide) header = placesSource(slide.ref, APP_HEADER_WIDTH, creditForRef(activities, slide.ref));
    }
    if (!header && firstPhotographed) {
      header = placesSource(firstPhotographed.ref, APP_HEADER_WIDTH, firstPhotographed.credit);
    }
    if (!header) {
      const r = input.resolvedDayHeaderUrls?.get(day.day);
      if (usable(r)) header = resolvedSource(r);
    }

    plan.days.push({ day: day.day, ...(header ? { header } : {}), stops });
  }

  // Apply the total cap: hero, stay, headers (day order), then stops (day order).
  let room = MAX_PLAN_ENTRIES - (plan.hero ? 1 : 0) - (plan.stay ? 1 : 0);
  for (const d of plan.days) {
    if (!d.header) continue;
    if (room > 0) room -= 1;
    else delete d.header;
  }
  for (const d of plan.days) {
    const keep = Math.max(0, Math.min(d.stops.length, room));
    d.stops = d.stops.slice(0, keep);
    room -= keep;
  }

  return plan;
}
