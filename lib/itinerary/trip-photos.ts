/**
 * Trip-wide photo assignment (pure, client-safe, total: never throws).
 *
 * The trip cover photo and the day photos (carousel slides / day headers) of one
 * itinerary must all be distinct. Photos are claimed once, in order: the trip
 * cover first, then days in order, stops in order. A stop whose primary photo is
 * already claimed falls back to its next photo; with none left it contributes no
 * slide, so a day with nothing new shows the existing placeholder instead of a
 * repeat.
 *
 * Identity of a photo: the full Places resource name AND "place id + position in
 * that place's photo list". Google can return a different photo token for the same
 * image on another request, so the cover's "first photo of place P" and a stop's
 * photos[0] of place P are treated as the same photo.
 */

import type { Activity, TripDay } from "../types";
import type { Slide } from "./carousel";
import { isValidPhotoRef } from "./maps-link";

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** "places/<id>/photos/<x>" -> "<id>", else null. */
function placeIdOf(ref: string): string | null {
  const m = /^places\/([^/]+)\/photos\//.exec(ref);
  return m ? m[1] : null;
}

/** The Places photo resource name inside a /api/place-photo?ref=... URL, else null. */
export function photoRefFromUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url.includes("/api/place-photo")) return null;
  const q = url.indexOf("?");
  if (q < 0) return null;
  try {
    const ref = new URLSearchParams(url.slice(q + 1)).get("ref");
    return isValidPhotoRef(ref) ? ref : null;
  } catch {
    return null;
  }
}

interface Candidate {
  ref: string;
  keys: string[];
}

/** A stop's photos in preference order (primary first), each with its identity keys. */
function candidatesOf(a: Activity): Candidate[] {
  const out: Candidate[] = [];
  const photos: unknown[] = Array.isArray(a.photos) ? a.photos : [];
  photos.forEach((p, i) => {
    if (!isValidPhotoRef(p) || out.some((c) => c.ref === p)) return;
    const pid = placeIdOf(p);
    out.push({ ref: p, keys: pid ? ["ref:" + p, `pos:${pid}#${i}`] : ["ref:" + p] });
  });
  const pr: unknown = a.photoRef;
  if (isValidPhotoRef(pr) && !out.some((c) => c.ref === pr)) {
    // photoRef is the stop's primary photo (Places first photo).
    const pid = placeIdOf(pr);
    out.unshift({ ref: pr, keys: pid ? ["ref:" + pr, `pos:${pid}#0`] : ["ref:" + pr] });
  }
  return out;
}

/**
 * Per-day Slides with no photo used twice across the trip and none equal to the
 * cover photo (`coverRef`, the cover's Places ref when the cover is a Places photo;
 * the cover is always the first photo of its place, see lib/destination-image.ts).
 * Every day number present in `days` gets an entry (possibly empty).
 */
export function assignTripSlides(
  days: readonly TripDay[],
  coverRef?: string | null,
): Map<number, Slide[]> {
  const out = new Map<number, Slide[]>();
  try {
    if (!Array.isArray(days)) return out;
    const used = new Set<string>();
    if (isValidPhotoRef(coverRef)) {
      used.add("ref:" + coverRef);
      const pid = placeIdOf(coverRef);
      if (pid) used.add(`pos:${pid}#0`);
    }
    for (const day of days) {
      if (!day || typeof day !== "object" || typeof day.day !== "number") continue;
      if (out.has(day.day)) continue;
      const slides: Slide[] = [];
      const activities: readonly Activity[] = Array.isArray(day.activities) ? day.activities : [];
      for (const a of activities) {
        if (!a || typeof a !== "object") continue;
        const pick = candidatesOf(a).find((c) => c.keys.every((k) => !used.has(k)));
        if (!pick) continue;
        for (const k of pick.keys) used.add(k);
        const title = str(a.title).trim();
        slides.push({ ref: pick.ref, name: title || str(a.placeName).trim(), time: str(a.time) });
      }
      out.set(day.day, slides);
    }
  } catch {
    /* total */
  }
  return out;
}

/** Day media given the day's trip-deduped slides (same rule as chooseDayMedia). */
export function dayMediaFor(
  activities: readonly Activity[],
  slides: readonly Slide[],
): "carousel" | "fallback-query" | "illustration" {
  if (!Array.isArray(activities)) return "fallback-query";
  const anyVerified = activities.some((a) => !!a && typeof a === "object" && a.verified === true);
  if (!anyVerified) return "fallback-query";
  return Array.isArray(slides) && slides.length > 0 ? "carousel" : "illustration";
}
