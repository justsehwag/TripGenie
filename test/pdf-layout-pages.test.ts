import { describe, it, expect } from "vitest";
import { layoutCover, layoutDay, type Rect } from "../lib/pdf-layout";

const inter = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const mkDay = (n: number) => ({
  activities: Array.from({ length: n }, (_, i) => ({
    title: "Stop " + i,
    description: "word ".repeat((i * 7) % 60),
  })),
});

describe("layoutCover", () => {
  it("is deterministic and keeps hero inside the page below the chrome", () => {
    const a = layoutCover([1, 2], "Goa Beach Escape");
    expect(layoutCover([1, 2], "Goa Beach Escape")).toEqual(a);
    expect(a.hero.x).toBe(0);
    expect(a.hero.w).toBe(612);
    expect(a.hero.y + a.hero.h).toBeLessThanOrEqual(792 - 28);
    expect(a.titleBaseline).toBe(792 - 140);
    expect(a.titleLines.length).toBeLessThanOrEqual(2);
  });
});

describe("layoutDay", () => {
  it("does not mutate input and is deterministic", () => {
    const d = mkDay(12);
    const snap = JSON.stringify(d);
    const a = layoutDay(d, true, 3);
    expect(JSON.stringify(d)).toBe(snap);
    expect(layoutDay(d, true, 3)).toEqual(a);
  });

  it("empty day has one page and no rows", () => {
    const l = layoutDay({ activities: [] }, false, 0);
    expect(l.pageCount).toBe(1);
    expect(l.rows).toEqual([]);
  });

  it("thumbnails never intersect text, cost or each other; rows stay on page", () => {
    for (let n = 0; n <= 40; n++) {
      for (const thumbs of [0, 1, 3, n]) {
        const l = layoutDay(mkDay(n), n % 2 === 0, thumbs);
        expect(l.rows.length).toBe(n);
        expect(l.rowsPerPage.reduce((s, v) => s + v, 0)).toBe(n);
        expect(l.rows.filter((r) => r.thumb).length).toBe(Math.min(thumbs, n));
        for (const r of l.rows) {
          expect(r.box.y).toBeGreaterThanOrEqual(70);
          expect(r.box.x + r.box.w).toBeLessThanOrEqual(612 - 54 + 1e-9);
          if (r.thumb) {
            expect(inter(r.thumb, r.textBlock)).toBe(false);
            expect(inter(r.thumb, r.costBox)).toBe(false);
            expect(r.thumb.y).toBeGreaterThanOrEqual(r.box.y);
            expect(r.thumb.y + r.thumb.h).toBeLessThanOrEqual(r.box.y + r.box.h);
            expect(r.thumb.x).toBeGreaterThanOrEqual(r.box.x);
          }
        }
        for (let i = 0; i < l.rows.length; i++)
          for (let j = i + 1; j < l.rows.length; j++)
            if (l.rows[i].page === l.rows[j].page) expect(inter(l.rows[i].box, l.rows[j].box)).toBe(false);
      }
    }
  });

  it("paginates in order and honours explicit thumbnail indices", () => {
    const l = layoutDay(mkDay(30), true, 0, [2, 29, 99, -1]);
    expect(l.pageCount).toBeGreaterThan(1);
    expect(l.rows.map((r) => r.activityIndex)).toEqual(Array.from({ length: 30 }, (_, i) => i));
    for (let i = 1; i < l.rows.length; i++) expect(l.rows[i].page).toBeGreaterThanOrEqual(l.rows[i - 1].page);
    expect(l.rows.filter((r) => r.thumb).map((r) => r.activityIndex)).toEqual([2, 29]);
    expect(l.rowsPerPage.every((c) => c > 0)).toBe(true);
    expect(l.timelineSpans.length).toBe(l.pageCount);
  });
});
