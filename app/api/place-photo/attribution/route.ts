import { type NextRequest } from "next/server";
import { googlePlacesApiKey } from "@/lib/config";
import { parsePhotoAttribution } from "@/lib/providers/google-places";

/**
 * Place-photo attribution route. Returns the author credit for a Google Place
 * photo reference ("places/<placeId>/photos/<photoId>") as `{ credit: string | null }`.
 *
 * The media endpoint behind /api/place-photo never returns author data, so this
 * route reads the Place resource's `photos` field (cheapest field mask that
 * returns photos) and picks the photo whose `name` equals the ref.
 *
 * Every outcome (bad ref, missing key, upstream failure, timeout, no match)
 * answers 200 with `{ credit: null }`. The API key travels only in the
 * `X-Goog-Api-Key` request header and never appears in the body, response
 * headers, logs, or any URL.
 *
 * Design: Attribution delivery 8a.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CACHE_CONTROL = "public, max-age=86400";
const NO_STORE = "no-store";
const TIMEOUT_MS = 5000;

/** Same shape as app/api/place-photo/route.ts. */
const PHOTO_REF_PATTERN = /^places\/[^/]+\/photos\/[^/]+$/;

const CACHE_MAX_ENTRIES = 500;
const cache = new Map<string, string | null>();

function remember(ref: string, credit: string | null): void {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(ref, credit);
}

function reply(credit: string | null, cacheable: boolean): Response {
  return Response.json(
    { credit },
    { status: 200, headers: { "Cache-Control": cacheable ? CACHE_CONTROL : NO_STORE } },
  );
}

export async function GET(request: NextRequest): Promise<Response> {
  const ref = (request.nextUrl.searchParams.get("ref") ?? "").trim();
  if (!ref || !PHOTO_REF_PATTERN.test(ref)) return reply(null, false);

  if (cache.has(ref)) return reply(cache.get(ref) ?? null, true);

  const key = googlePlacesApiKey();
  if (!key) return reply(null, false);

  // "places/<placeId>/photos/<photoId>" -> "places/<placeId>"
  const placeName = ref.slice(0, ref.indexOf("/photos/"));
  const url = `https://places.googleapis.com/v1/${placeName}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const upstream = await fetch(url, {
      headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "photos" },
      signal: controller.signal,
    });
    if (!upstream.ok) return reply(null, false);

    const data = (await upstream.json()) as { photos?: unknown };
    const photos = Array.isArray(data?.photos) ? data.photos : [];
    const match = photos.find(
      (p): p is { name: string } =>
        !!p && typeof p === "object" && (p as { name?: unknown }).name === ref,
    );
    const credit = match ? (parsePhotoAttribution(match) ?? null) : null;
    remember(ref, credit);
    return reply(credit, true);
  } catch {
    return reply(null, false);
  } finally {
    clearTimeout(timer);
  }
}
