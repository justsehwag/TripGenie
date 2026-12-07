import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { assignTripSlides, dayMediaFor, photoRefFromUrl } from "../lib/itinerary/trip-photos";
import { buildLoadPlan } from "../lib/pdf-images/plan";
import { buildPlacePhotoUrl } from "../lib/pdf-images/sources";
import type { TripDay } from "../lib/types";

// Place P<n>, photo position i, request token t (Google may hand out a new token per request).
const ph = (n: number, i = 0, t = "a") => `places/P${n}/photos/${t}${i}`;

function stop(title: string, photos: string[], extra: Record<string, unknown> = {}) {
  return { time: "09:00", title, verified: true, photos, ...(photos[0] ? { photoRef: photos[0] } : {}), ...extra };
}
function day(d: number, acts: unknown[]): TripDay {
  return { day: d, date: "", activities: acts } as unknown as TripDay;
}
const allRefs = (m: Map<number, { ref: string }[]>) => [...m.values()].flatMap((s) => s.map((x) => x.ref));

describe("trip-wide photo dedupe (task 10)", () => {
  it("days that share a stop photo get distinct day photos", () => {
    const burj = stop("Burj Khalifa", [ph(1, 0), ph(1, 1)]);
    const days = [day(1, [burj, stop("Dubai Mall", [ph(2)])]), day(2, [{ ...burj }, stop("Frame", [ph(3)])]), day(3, [{ ...burj }])];
    const m = assignTripSlides(days);
    expect(m.get(1)!.map((s) => s.ref)).toEqual([ph(1, 0), ph(2)]);
    // Day 2: Burj Khalifa's first photo is taken, so its next photo is used.
    expect(m.get(2)!.map((s) => s.ref)).toEqual([ph(1, 1), ph(3)]);
    // Day 3: nothing unused left: empty, so the day shows the placeholder.
    expect(m.get(3)).toEqual([]);
    expect(dayMediaFor(days[2].activities, m.get(3)!)).toBe("illustration");
    const refs = allRefs(m);
    expect(new Set(refs).size).toBe(refs.length);
  });

  it("the trip cover photo differs from every day photo when alternatives exist", () => {
    // Cover: first photo of the top attraction (place 1), fetched with another token.
    const coverUrl = "/api/place-photo?ref=" + encodeURIComponent(ph(1, 0, "cover")) + "&w=1600";
    expect(photoRefFromUrl(coverUrl)).toBe(ph(1, 0, "cover"));
    const days = [day(1, [stop("Burj Khalifa", [ph(1, 0), ph(1, 1)]), stop("Mall", [ph(2)])])];
    const m = assignTripSlides(days, photoRefFromUrl(coverUrl));
    expect(m.get(1)!.map((s) => s.ref)).toEqual([ph(1, 1), ph(2)]);
  });

  it("with only one photo available, later slots fall back instead of repeating", () => {
    const only = stop("Burj Khalifa", [ph(1)]);
    const coverRef = ph(9);
    const m = assignTripSlides([day(1, [only]), day(2, [{ ...only }])], coverRef);
    expect(m.get(1)!.map((s) => s.ref)).toEqual([ph(1)]);
    expect(m.get(2)).toEqual([]);
    // Cover is the only photo: no day repeats it.
    const n = assignTripSlides([day(1, [stop("Burj", [ph(1, 0)])])], ph(1, 0, "other-token"));
    expect(n.get(1)).toEqual([]);
  });

  it("the PDF uses the same deduped photos as the itinerary", () => {
    const burj = stop("Burj Khalifa", [ph(1, 0), ph(1, 1)]);
    const days = [day(1, [burj]), day(2, [{ ...burj }]), day(3, [{ ...burj }])];
    const resolvedHeroUrl = { url: buildPlacePhotoUrl(ph(1, 0, "c"), 1600) };
    const plan = buildLoadPlan({ days, heroQuery: "Dubai", resolvedHeroUrl });
    const m = assignTripSlides(days, ph(1, 0, "c"));
    expect(plan.days.map((d) => (d.header as { ref?: string } | undefined)?.ref)).toEqual([
      m.get(1)![0]?.ref,
      m.get(2)![0]?.ref,
      m.get(3)![0]?.ref,
    ]);
    expect(plan.days[0].header).toMatchObject({ ref: ph(1, 1) });
    expect(plan.days[1].header).toBeUndefined();
  });

  it("property: no photo (by ref or by place + position) is used twice, nor the cover", () => {
    const stopArb = fc.record({
      place: fc.integer({ min: 1, max: 4 }),
      count: fc.integer({ min: 0, max: 3 }),
      token: fc.constantFrom("a", "b"),
    });
    fc.assert(
      fc.property(
        fc.array(fc.array(stopArb, { maxLength: 4 }), { maxLength: 5 }),
        fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
        (spec, coverPlace) => {
          const days = spec.map((acts, i) =>
            day(i + 1, acts.map((s, j) => stop("s" + j, Array.from({ length: s.count }, (_, k) => ph(s.place, k, s.token))))),
          );
          const cover = coverPlace === undefined ? null : ph(coverPlace, 0, "cover");
          const m = assignTripSlides(days, cover);
          const refs = allRefs(m);
          expect(new Set(refs).size).toBe(refs.length);
          const pos = refs.map((r) => r.replace(/photos\/[ab]/, "photos/"));
          expect(new Set(pos).size).toBe(pos.length);
          if (coverPlace !== undefined) expect(pos).not.toContain(`places/P${coverPlace}/photos/0`);
        },
      ),
      { numRuns: 200 },
    );
  });
});
