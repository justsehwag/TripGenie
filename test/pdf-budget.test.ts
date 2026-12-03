import { describe, it, expect } from "vitest";
import type { PdfImage, DayImages } from "@/lib/pdf";
import { estimatePdfBytes, dropToFitBudget, PDF_MAX_BYTES } from "@/lib/pdf-images/budget";

const img = (key: string, n: number): PdfImage => ({ bytes: new Uint8Array(n), width: 10, height: 10, key });

describe("pdf budget", () => {
  it("counts each distinct key once", () => {
    const byDay = new Map<number, DayImages>([
      [1, { header: img("a", 1000), stops: [{ activityIndex: 0, image: img("a", 1000) }] }],
    ]);
    const one = estimatePdfBytes({ byDay, dayCount: 1 });
    const none = estimatePdfBytes({ byDay: new Map(), dayCount: 1 });
    expect(one - none).toBe(1000 + 400);
  });

  it("returns unchanged inputs when under budget", () => {
    const byDay = new Map<number, DayImages>([[1, { header: img("h", 10) }]]);
    const r = dropToFitBudget({ byDay, dayCount: 1 }, PDF_MAX_BYTES);
    expect(r.droppedToFit).toBe(false);
    expect(r.result.byDay.get(1)?.header).toBeDefined();
  });

  it("drops stops last day first, then headers, one at a time, never the hero", () => {
    const mk = (d: number): DayImages => ({
      header: img(`h${d}`, 1000),
      stops: [0, 1].map((i) => ({ activityIndex: i, image: img(`s${d}${i}`, 1000) })),
    });
    const byDay = new Map<number, DayImages>([[1, mk(1)], [2, mk(2)]]);
    const inputs = { hero: img("hero", 1000), byDay, dayCount: 2 };
    const full = estimatePdfBytes(inputs);
    // budget allows removing exactly 3 images' worth
    const r = dropToFitBudget(inputs, full - 3 * 1400);
    expect(r.droppedToFit).toBe(false);
    expect(r.result.byDay.get(2)!.stops).toHaveLength(0);
    expect(r.result.byDay.get(1)!.stops).toHaveLength(1);
    expect(r.result.byDay.get(2)!.header).toBeDefined();
    // inputs not mutated
    expect(byDay.get(2)!.stops).toHaveLength(2);

    const all = dropToFitBudget(inputs, 0);
    expect(all.droppedToFit).toBe(true);
    expect(all.result.hero?.key).toBe("hero");
    expect(all.result.byDay.get(1)!.header).toBeUndefined();
    expect(all.result.byDay.get(2)!.stops).toHaveLength(0);
  });

  it("removes headers last day first after stops are gone", () => {
    const byDay = new Map<number, DayImages>([
      [1, { header: img("h1", 1000) }],
      [2, { header: img("h2", 1000) }],
    ]);
    const inputs = { byDay, dayCount: 2 };
    const r = dropToFitBudget(inputs, estimatePdfBytes(inputs) - 1400);
    expect(r.result.byDay.get(2)!.header).toBeUndefined();
    expect(r.result.byDay.get(1)!.header).toBeDefined();
  });
});
