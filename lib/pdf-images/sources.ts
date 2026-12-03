/**
 * PDF image sources: URL, provenance and request-kind helpers (pure).
 * Requirements: 1.6, 9.6, 9.7, 9.9, 9.11, 9.13.
 *
 * Client-safety: this module runs in the browser (components/planner.tsx ->
 * loader), so it must not import lib/imagery.ts, which reads lib/config.ts
 * (server-only per test/itinerary-client-safety.test.ts). The checks below are
 * self-contained: Wikimedia URLs are pinned to the fixed host set (a subset of
 * the default image-host allowlist) and place-photo URLs must match the same
 * strict shape `isAllowedResultUrl` enforces.
 */

export type Provenance = "google-places" | "wikimedia";

const WIKIMEDIA_HOSTS: readonly string[] = [
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
  "commons.wikimedia.org",
];

const SAME_ORIGIN_PERMITTED_PATHS: readonly string[] = [
  "/api/image",
  "/api/place-photo",
  "/api/place-photo/attribution",
];

/** Exact URL shape the app uses (components/itinerary-parts.tsx, day-carousel.tsx). */
export function buildPlacePhotoUrl(ref: string, w: number): string {
  return "/api/place-photo?ref=" + encodeURIComponent(ref) + "&w=" + w;
}

/**
 * Returns the same-origin path+query when `url` is a root-relative path or an
 * absolute URL on `origin`; otherwise null.
 */
function sameOriginPath(url: string, origin?: string): { pathname: string; relative: string } | null {
  if (typeof url !== "string" || url === "") return null;
  if (url.startsWith("/")) {
    if (url.startsWith("//") || url.startsWith("/\\")) return null;
    try {
      const u = new URL(url, "http://local.invalid");
      if (u.origin !== "http://local.invalid") return null;
      return { pathname: u.pathname, relative: u.pathname + u.search };
    } catch {
      return null;
    }
  }
  if (!origin) return null;
  try {
    const u = new URL(url);
    if (u.origin !== new URL(origin).origin) return null;
    return { pathname: u.pathname, relative: u.pathname + u.search };
  } catch {
    return null;
  }
}

const PLACE_PHOTO_REF_PATTERN = /^places\/[^/]+\/photos\/[^/]+$/;
const PLACE_PHOTO_MAX_WIDTH = 1600;

/**
 * Strict root-relative `/api/place-photo?ref=places/../photos/..[&w=N]` shape
 * (same rules as `isAllowedResultUrl` in lib/imagery.ts).
 */
export function isPlacePhotoResultUrl(value: string): boolean {
  if (typeof value !== "string" || !value.startsWith("/api/place-photo?")) return false;
  let u: URL;
  try {
    u = new URL(value, "http://local.invalid");
  } catch {
    return false;
  }
  if (u.origin !== "http://local.invalid" || u.pathname !== "/api/place-photo") return false;
  const keys = Array.from(u.searchParams.keys());
  if (keys.some((k) => k !== "ref" && k !== "w")) return false;
  if (u.searchParams.getAll("ref").length !== 1) return false;
  if (u.searchParams.getAll("w").length > 1) return false;
  if (!PLACE_PHOTO_REF_PATTERN.test(u.searchParams.get("ref") ?? "")) return false;
  const w = u.searchParams.get("w");
  if (w !== null) {
    if (!/^\d{1,4}$/.test(w)) return false;
    const n = Number(w);
    if (n < 1 || n > PLACE_PHOTO_MAX_WIDTH) return false;
  }
  return true;
}

/** An allowlisted Wikimedia image URL or the strict place-photo shape (client-safe). */
export function isAllowedPdfImageUrl(value: string): boolean {
  return isWikimediaUrl(value) || isPlacePhotoResultUrl(value);
}

function isWikimediaUrl(url: string): boolean {
  if (typeof url !== "string" || url === "") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && WIKIMEDIA_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

/** Provenance from URL shape only, never from the endpoint that returned it. */
export function classifyProvenance(url: string, origin?: string): Provenance | null {
  const local = sameOriginPath(url, origin);
  if (local) return local.pathname === "/api/place-photo" ? "google-places" : null;
  return isWikimediaUrl(url) ? "wikimedia" : null;
}

/** Same-origin image/photo/attribution endpoint, or an allowlisted Wikimedia GET. */
export function isPermittedRequest(url: string, origin?: string, method: string = "GET"): boolean {
  const local = sameOriginPath(url, origin);
  if (local) return SAME_ORIGIN_PERMITTED_PATHS.includes(local.pathname);
  return method.toUpperCase() === "GET" && isWikimediaUrl(url);
}
