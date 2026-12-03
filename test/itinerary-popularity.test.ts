import { describe, expect, it } from "vitest";
import {
  bucketFor,
  dedupeByPlaceId,
  isMustSee,
  rankPlaces,
  scorePlace,
} from "../lib/itinerary/popularity";

interface Fixture {
  placeId: string;
  name: string;
  rating: number | null;
  userRatingCount: number | null;
  location: { lat: number; lng: number };
}

const DUBAI: Fixture[] = [
  { placeId: "burj", name: "Burj Khalifa", rating: 4.7, userRatingCount: 150000, location: { lat: 25.1972, lng: 55.2744 } },
  { placeId: "mall", name: "The Dubai Mall", rating: 4.7, userRatingCount: 200000, location: { lat: 25.1985, lng: 55.2796 } },
  { placeId: "fountain", name: "Dubai Fountain", rating: 4.8, userRatingCount: 60000, location: { lat: 25.195, lng: 55.2754 } },
  { placeId: "frame", name: "Dubai Frame", rating: 4.5, userRatingCount: 70000, location: { lat: 25.2355, lng: 55.3004 } },
  { placeId: "village", name: "Global Village", rating: 4.4, userRatingCount: 100000, location: { lat: 25.0713, lng: 55.3086 } },
  { placeId: "museum", name: "Small Museum", rating: 4.6, userRatingCount: 300, location: { lat: 25.2637, lng: 55.2972 } },
  { placeId: "cafe", name: "Tiny Cafe", rating: 4.9, userRatingCount: 40, location: { lat: 25.2048, lng: 55.2708 } },
  { placeId: "unrated", name: "Unrated Spot", rating: null, userRatingCount: null, location: { lat: 25.2285, lng: 55.2867 } },
  { placeId: "creek", name: "Dubai Creek", rating: 4.5, userRatingCount: 20000, location: { lat: 25.2631, lng: 55.3317 } },
  { placeId: "souk", name: "Gold Souk", rating: 4.2, userRatingCount: 30000, location: { lat: 25.2867, lng: 55.2972 } },
];

describe("popularity ranking: Dubai fixture", () => {
  it("puts Burj Khalifa and The Dubai Mall in the top 2", () => {
    const ranked = rankPlaces(DUBAI);
    const top2 = ranked.slice(0, 2).map((p) => p.placeId).sort();
    expect(top2).toEqual(["burj", "mall"]);
  });

  it("does not mark low-review places as must-see", () => {
    const ranked = rankPlaces(DUBAI);
    const by = (id: string) => ranked.find((p) => p.placeId === id)!;
    expect(by("museum").mustSee).toBe(false);
    expect(by("cafe").mustSee).toBe(false);
    expect(by("unrated").mustSee).toBe(false);
    expect(isMustSee(by("museum"))).toBe(false);
    for (const id of ["burj", "mall", "fountain"]) expect(by(id).mustSee).toBe(true);
    // a 4.9 cafe with 40 reviews must not outrank the big landmarks
    expect(by("cafe").popularityScore).toBeLessThan(by("burj").popularityScore);
  });

  it("scores missing data as 0 and buckets it low", () => {
    const unrated = DUBAI.find((p) => p.placeId === "unrated")!;
    expect(scorePlace(unrated)).toBe(0);
    expect(scorePlace({ placeId: "x", rating: 4.5, userRatingCount: null })).toBe(0);
    expect(scorePlace({ placeId: "y", rating: null, userRatingCount: 1000 })).toBe(0);
    expect(bucketFor(0)).toBe("low");
    const ranked = rankPlaces(DUBAI);
    const u = ranked.find((p) => p.placeId === "unrated")!;
    expect(u.popularityScore).toBe(0);
    expect(u.popularityBucket).toBe("low");
  });

  it("groups Burj Khalifa, Dubai Mall and Dubai Fountain together", () => {
    const ranked = rankPlaces(DUBAI);
    const g = (id: string) => ranked.find((p) => p.placeId === id)!.groupId;
    expect(g("burj")).toBe(g("mall"));
    expect(g("burj")).toBe(g("fountain"));
    expect(g("frame")).not.toBe(g("burj"));
    expect(g("village")).not.toBe(g("burj"));
  });

  it("dedupes to one entry per placeId", () => {
    const withDupes = [...DUBAI, DUBAI[0], DUBAI[1], { ...DUBAI[2] }];
    expect(dedupeByPlaceId(withDupes)).toHaveLength(DUBAI.length);
    const ranked = rankPlaces(withDupes);
    const ids = ranked.map((p) => p.placeId);
    expect(ranked).toHaveLength(DUBAI.length);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
