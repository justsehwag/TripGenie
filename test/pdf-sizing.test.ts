import { describe, it, expect } from "vitest";
import {
  SLOT_WIDTHS,
  LONG_EDGE_CAPS,
  JPEG_QUALITY,
  targetLongEdge,
  requestWidth,
  type ImageSlot,
} from "../lib/pdf-images/sizing";

const slots: ImageSlot[] = ["hero", "dayHeader", "thumbnail"];

describe("pdf sizing", () => {
  it("has fixed widths, caps and quality", () => {
    expect(SLOT_WIDTHS).toEqual({ hero: 1600, dayHeader: 1200, thumbnail: 480 });
    expect(LONG_EDGE_CAPS).toEqual({ hero: 1600, dayHeader: 1200, thumbnail: 480 });
    expect(JPEG_QUALITY).toBe(0.75);
  });

  it("targetLongEdge is min(source, cap) and never enlarges", () => {
    expect(targetLongEdge(4000, 1600)).toBe(1600);
    expect(targetLongEdge(300, 480)).toBe(300);
    expect(targetLongEdge(480, 480)).toBe(480);
    expect(targetLongEdge(0, 480)).toBe(0);
    expect(targetLongEdge(NaN, 480)).toBe(0);
  });

  it("requestWidth falls back to fixed widths", () => {
    for (const s of slots) expect(requestWidth(s)).toBe(SLOT_WIDTHS[s]);
  });

  it("requestWidth reuses the app ref width and stays within 100..1600", () => {
    expect(requestWidth("thumbnail", 640)).toBe(640);
    expect(requestWidth("hero", 800)).toBe(800);
    expect(requestWidth("hero", 5000)).toBe(1600);
    expect(requestWidth("thumbnail", 20)).toBe(100);
    expect(requestWidth("dayHeader", 0)).toBe(1200);
  });
});
