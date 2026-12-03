// Pure PDF size budget (Requirements 5.5, 5.6). No DOM, network or canvas access.
import type { PdfImage, DayImages } from "@/lib/pdf";

export const PDF_MAX_BYTES = 8_388_608; // 8 MB

/** Fixed text overhead per page (content streams, fonts, annotations). */
const PAGE_OVERHEAD_BYTES = 4_000;
/** Cover + cost summary + credits pages on top of one page per day. */
const EXTRA_PAGES = 3;
/** Image XObject dictionary text per distinct image. */
const IMAGE_FRAMING_BYTES = 400;

export interface SizeEstimateInputs {
  hero?: PdfImage;
  byDay: Map<number, DayImages>;
  dayCount: number;
}

/** Estimated PDF size; each distinct image `key` is counted once (matches the writer's de-duplication). */
export function estimatePdfBytes(inputs: SizeEstimateInputs): number {
  const seen = new Set<string>();
  let total = (Math.max(0, inputs.dayCount) + EXTRA_PAGES) * PAGE_OVERHEAD_BYTES;
  const add = (img?: PdfImage) => {
    if (!img || seen.has(img.key)) return;
    seen.add(img.key);
    total += img.bytes.length + IMAGE_FRAMING_BYTES;
  };
  add(inputs.hero);
  for (const d of inputs.byDay.values()) {
    add(d.header);
    for (const s of d.stops ?? []) add(s.image);
  }
  return total;
}

/**
 * Removes images one at a time until the estimate is at or below `maxBytes`:
 * stop thumbnails (last day to day 1, last stop first), then day headers
 * (last day to day 1). The hero is never removed. Inputs are not mutated.
 * `droppedToFit` is true only when the estimate still exceeds `maxBytes`
 * after every eligible image is gone (drives the "larger than 8 MB" notice).
 */
export function dropToFitBudget(
  inputs: SizeEstimateInputs,
  maxBytes: number = PDF_MAX_BYTES,
): { result: SizeEstimateInputs; droppedToFit: boolean } {
  const byDay = new Map<number, DayImages>();
  for (const [day, d] of inputs.byDay) byDay.set(day, { ...d, stops: d.stops ? [...d.stops] : undefined });
  const result: SizeEstimateInputs = { hero: inputs.hero, byDay, dayCount: inputs.dayCount };

  const over = () => estimatePdfBytes(result) > maxBytes;
  if (!over()) return { result, droppedToFit: false };

  const daysDesc = [...byDay.keys()].sort((a, b) => b - a);

  for (const day of daysDesc) {
    const d = byDay.get(day)!;
    while (d.stops && d.stops.length > 0) {
      d.stops.pop();
      if (!over()) return { result, droppedToFit: false };
    }
  }
  for (const day of daysDesc) {
    const d = byDay.get(day)!;
    if (d.header) {
      d.header = undefined;
      if (!over()) return { result, droppedToFit: false };
    }
  }
  return { result, droppedToFit: true };
}
