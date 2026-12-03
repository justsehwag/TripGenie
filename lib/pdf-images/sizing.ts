/**
 * Image sizing constants and helpers for PDF export (pure, no I/O).
 * Requirements 5.1, 5.2, 9.7, 9.8.
 */

export type ImageSlot = "hero" | "dayHeader" | "thumbnail";

/** Fixed request widths used when no App_Image_Ref exists for a slot. */
export const SLOT_WIDTHS: Record<ImageSlot, number> = {
  hero: 1600,
  dayHeader: 1200,
  thumbnail: 480,
};

/** Long-edge caps for re-encoded output. */
export const LONG_EDGE_CAPS: Record<ImageSlot, number> = {
  hero: 1600,
  dayHeader: 1200,
  thumbnail: 480,
};

/** Fixed JPEG quality for the whole export (inside 0.70..0.80). */
export const JPEG_QUALITY = 0.75;

/** Photo_Proxy width bounds (app/api/place-photo/route.ts). */
export const MIN_REQUEST_WIDTH = 100;
export const MAX_REQUEST_WIDTH = 1600;

/** min(source, cap); never enlarges. Invalid input yields 0. */
export function targetLongEdge(sourceLongEdge: number, cap: number): number {
  if (!Number.isFinite(sourceLongEdge) || sourceLongEdge <= 0) return 0;
  return Math.min(Math.round(sourceLongEdge), cap);
}

/**
 * Width to request for a slot: the App_Image_Ref width when one exists (so the
 * browser cache can serve the same URL), else the slot's fixed width. Always
 * kept inside the Photo_Proxy range 100..1600.
 */
export function requestWidth(slot: ImageSlot, appRefWidth?: number): number {
  const w =
    typeof appRefWidth === "number" && Number.isFinite(appRefWidth) && appRefWidth > 0
      ? Math.round(appRefWidth)
      : SLOT_WIDTHS[slot];
  return Math.min(MAX_REQUEST_WIDTH, Math.max(MIN_REQUEST_WIDTH, w));
}
