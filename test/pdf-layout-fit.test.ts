import { describe, it, expect } from "vitest";
import { fitImage, type Rect } from "../lib/pdf-layout";

const EPS = 1e-6;
const slot: Rect = { x: 10, y: 20, w: 200, h: 100 };

describe("fitImage", () => {
  it("cover: wide image fills height and overflows width", () => {
    const r = fitImage(400, 100, slot, "cover");
    expect(r.h).toBeCloseTo(100);
    expect(r.w).toBeCloseTo(400);
    expect(r.x).toBeCloseTo(-90);
    expect(r.y).toBeCloseTo(20);
  });

  it("cover: tall image fills width and overflows height", () => {
    const r = fitImage(100, 400, slot, "cover");
    expect(r.w).toBeCloseTo(200);
    expect(r.h).toBeCloseTo(800);
    expect(r.w).toBeGreaterThanOrEqual(slot.w - EPS);
    expect(r.h).toBeGreaterThanOrEqual(slot.h - EPS);
  });

  it("contain: wide image fits width, centred vertically", () => {
    const r = fitImage(400, 100, slot, "contain");
    expect(r.w).toBeCloseTo(200);
    expect(r.h).toBeCloseTo(50);
    expect(r.x).toBeCloseTo(10);
    expect(r.y).toBeCloseTo(45);
  });

  it("contain: stays inside slot and keeps aspect at extremes", () => {
    for (const [w, h] of [[1, 20000], [20000, 1], [1, 1], [20000, 20000]]) {
      const r = fitImage(w, h, slot, "contain");
      expect(r.x).toBeGreaterThanOrEqual(slot.x - EPS);
      expect(r.y).toBeGreaterThanOrEqual(slot.y - EPS);
      expect(r.x + r.w).toBeLessThanOrEqual(slot.x + slot.w + EPS);
      expect(r.y + r.h).toBeLessThanOrEqual(slot.y + slot.h + EPS);
      expect(r.w / r.h).toBeCloseTo(w / h, 6);
    }
  });

  it("does not mutate the slot", () => {
    const s = { ...slot };
    fitImage(30, 40, s, "cover");
    expect(s).toEqual(slot);
  });
});
