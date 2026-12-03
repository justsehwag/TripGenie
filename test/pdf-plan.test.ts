import { describe, expect, it } from "vitest";
import { buildLoadPlan, MAX_PLAN_ENTRIES } from "../lib/pdf-images/plan";
import { buildPlacePhotoUrl } from "../lib/pdf-images/sources";
import type { TripDay } from "../lib/types";

const ref = (n: number) => `places/P${n}/photos/H${n}`;

function stop(n: number | null, extra: Record<string, unknown> = {}) {
  return { time: "09:00", title: "S" + n, ...(n !== null ? { photoRef: ref(n), photos: [ref(n)] } : {}), ...extra };
}
function day(d: number, acts: unknown[]): TripDay {
  return { day: d, date: "", activities: acts } as unknown as TripDay;
}

describe("buildLoadPlan", () => {
  it("hero reuses the resolved URL, else a destination source with useDestinationImage params", () => {
    const a = buildLoadPlan({ days: [], heroQuery: "Goa", resolvedHeroUrl: { url: "https://upload.wikimedia.org/x.jpg", srcset: "s" } });
    expect(a.hero).toEqual({ kind: "resolved-url", url: "https://upload.wikimedia.org/x.jpg", srcset: "s" });
    const b = buildLoadPlan({ days: [], heroQuery: "Goa" });
    expect(b.hero).toEqual({ kind: "destination", query: "Goa", slot: 0, size: "card" });
  });

  it("uses app URLs byte for byte and carries attribution", () => {
    const p = buildLoadPlan({
      days: [day(1, [stop(1, { photoAttribution: "Ann" }), stop(2)])],
      heroQuery: "Goa",
    });
    const d = p.days[0];
    expect(d.header).toMatchObject({ kind: "places", ref: ref(1), url: buildPlacePhotoUrl(ref(1), 1280), attribution: "Ann" });
    expect(d.stops[0].source).toMatchObject({ url: buildPlacePhotoUrl(ref(1), 160), attribution: "Ann" });
    expect(d.stops[1]).toMatchObject({ activityIndex: 1, source: { url: buildPlacePhotoUrl(ref(2), 160) } });
    expect((d.stops[1].source as { attribution?: string }).attribution).toBeUndefined();
  });

  it("header prefers hero.photoRef, falls back to carousel slide then first photographed stop", () => {
    // Day 2's only photo is already used by day 1's hero: hero map has no entry for day 2.
    const shared = stop(1);
    const p = buildLoadPlan({ days: [day(1, [shared]), day(2, [{ ...shared }, stop(3, { verified: false })])], heroQuery: "x" });
    expect(p.days[0].header).toMatchObject({ ref: ref(1) });
    // Day 2: hero has ref(3) (first unused), so header is ref(3).
    expect(p.days[1].header).toMatchObject({ ref: ref(3) });
    // Day with only a used photo: falls back to first photographed stop.
    const q = buildLoadPlan({ days: [day(1, [stop(1)]), day(2, [stop(1)])], heroQuery: "x" });
    expect(q.days[1].header).toMatchObject({ kind: "places", ref: ref(1) });
  });

  it("stop thumbnails: photoRef else photos[0], max 3, in order", () => {
    const acts = [
      { time: "1", title: "a", photos: [ref(9)] },
      stop(1), stop(2), stop(3), stop(4),
    ];
    const p = buildLoadPlan({ days: [day(1, acts)], heroQuery: "x" });
    expect(p.days[0].stops.map((s) => s.activityIndex)).toEqual([0, 1, 2]);
    expect((p.days[0].stops[0].source as { ref: string }).ref).toBe(ref(9));
  });

  it("uses resolved-url for slots with only an /api/image image, and adds stay", () => {
    const p = buildLoadPlan({
      days: [day(1, [stop(null)])],
      heroQuery: "x",
      resolvedDayHeaderUrls: new Map([[1, { url: "/api/img/h" }]]),
      resolvedStopUrls: new Map([["1:0", { url: "/api/img/s", srcset: "a 1x" }]]),
      stayImageUrl: { url: "/api/img/stay" },
    });
    expect(p.days[0].header).toEqual({ kind: "resolved-url", url: "/api/img/h" });
    expect(p.days[0].stops[0].source).toEqual({ kind: "resolved-url", url: "/api/img/s", srcset: "a 1x" });
    expect(p.stay).toEqual({ kind: "resolved-url", url: "/api/img/stay" });
  });

  it("caps at 40 entries, keeping hero, stay, headers, then early days' thumbnails", () => {
    const days = Array.from({ length: 20 }, (_, i) => day(i + 1, [stop(i * 10 + 1), stop(i * 10 + 2), stop(i * 10 + 3)]));
    const p = buildLoadPlan({ days, heroQuery: "x", stayImageUrl: { url: "/s" } });
    const count = (p.hero ? 1 : 0) + (p.stay ? 1 : 0) + p.days.reduce((n, d) => n + (d.header ? 1 : 0) + d.stops.length, 0);
    expect(count).toBe(MAX_PLAN_ENTRIES);
    expect(p.days.every((d) => d.header)).toBe(true); // 20 headers
    expect(p.days[0].stops).toHaveLength(3);
    expect(p.days[19].stops).toHaveLength(0);
    expect(p.days.every((d) => d.stops.length <= 3)).toBe(true);
  });

  it("drops headers of the latest days when headers alone exceed the cap", () => {
    const days = Array.from({ length: 45 }, (_, i) => day(i + 1, [stop(i + 1)]));
    const p = buildLoadPlan({ days, heroQuery: "x" });
    const headers = p.days.filter((d) => d.header).map((d) => d.day);
    expect(headers).toHaveLength(MAX_PLAN_ENTRIES - 1);
    expect(headers[0]).toBe(1);
    expect(p.days.every((d) => d.stops.length === 0)).toBe(true);
  });
});
