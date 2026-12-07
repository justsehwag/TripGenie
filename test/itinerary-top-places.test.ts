import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BatchRequest } from "@/lib/itinerary/batch-wire";
import { createCandidateCache, landmarkCache } from "@/lib/itinerary/candidate-search";
import { runPlacesFirstBatch, type PlacesFirstDeps } from "@/lib/itinerary/places-first-batch";
import { clearPolishMemo } from "@/lib/itinerary/polish";
import { MAX_PINS_PER_DAY, MAX_PINS_PER_TRIP } from "@/lib/itinerary/plan-trip";
import { correctDestinationName } from "@/lib/destination-correct";
import type { PlaceCandidate } from "@/lib/providers/google-places";

function cand(
  id: string,
  name: string,
  address: string,
  lat: number,
  lng: number,
  count: number,
  extra: Partial<PlaceCandidate> = {},
): PlaceCandidate {
  return {
    placeId: id,
    name,
    address,
    location: { lat, lng },
    rating: 4.6,
    userRatingCount: count,
    hours: null,
    utcOffsetMinutes: 240,
    types: ["tourist_attraction", "point_of_interest"],
    primaryType: "tourist_attraction",
    businessStatus: "OPERATIONAL",
    googleMapsUri: null,
    photos: [],
    ...extra,
  };
}

const DUBAI_ADDR = "Dubai - United Arab Emirates";
const DUBAI_LANDMARKS = [
  cand("burj", "Burj Khalifa", DUBAI_ADDR, 25.1972, 55.2744, 100000),
  cand("mall", "The Dubai Mall", DUBAI_ADDR, 25.1985, 55.2796, 200000, {
    types: ["shopping_mall", "point_of_interest"],
    primaryType: "shopping_mall",
  }),
  cand("fountain", "The Dubai Fountain", DUBAI_ADDR, 25.1953, 55.2754, 90000),
  cand("frame", "Dubai Frame", DUBAI_ADDR, 25.2355, 55.3005, 80000),
  cand("marina", "Dubai Marina Walk", DUBAI_ADDR, 25.0805, 55.1403, 70000),
];
const DUBAI_ORDINARY = [
  cand("o1", "Quiet Garden Walk", DUBAI_ADDR, 25.21, 55.28, 900, { types: ["park"], primaryType: "park" }),
  cand("o2", "Old Town Museum", DUBAI_ADDR, 25.26, 55.3, 800, { types: ["museum"], primaryType: "museum" }),
  cand("o3", "Heritage Lane", DUBAI_ADDR, 25.27, 55.3, 700, { types: ["museum"], primaryType: "museum" }),
  cand("o4", "Creek Boardwalk", DUBAI_ADDR, 25.23, 55.33, 650, { types: ["park"], primaryType: "park" }),
  cand("o5", "Textile Souk Corner", DUBAI_ADDR, 25.265, 55.295, 600, { types: ["museum"], primaryType: "museum" }),
  cand("o6", "Beach Park Strip", DUBAI_ADDR, 25.2, 55.2, 550, { types: ["park"], primaryType: "park" }),
];

const PARIS_ADDR = "Paris, France";
const PARIS_LANDMARKS = [
  cand("eiffel", "Eiffel Tower", PARIS_ADDR, 48.8584, 2.2945, 400000),
  cand("louvre", "Louvre Museum", PARIS_ADDR, 48.8606, 2.3376, 300000, { types: ["museum"], primaryType: "museum" }),
  cand("notre", "Notre-Dame Cathedral", PARIS_ADDR, 48.853, 2.3499, 150000),
];
const PARIS_ORDINARY = [
  cand("p1", "Small Garden", PARIS_ADDR, 48.87, 2.33, 900, { types: ["park"], primaryType: "park" }),
  cand("p2", "Local Gallery", PARIS_ADDR, 48.88, 2.34, 800, { types: ["museum"], primaryType: "museum" }),
  cand("p3", "Quiet Square", PARIS_ADDR, 48.84, 2.35, 700, { types: ["park"], primaryType: "park" }),
  cand("p4", "Corner Museum", PARIS_ADDR, 48.85, 2.36, 650, { types: ["museum"], primaryType: "museum" }),
];

function body(list: PlaceCandidate[]) {
  return {
    places: list.map((c) => ({
      id: c.placeId,
      displayName: { text: c.name },
      formattedAddress: c.address,
      location: { latitude: c.location.lat, longitude: c.location.lng },
      businessStatus: "OPERATIONAL",
      types: c.types,
      primaryType: c.primaryType,
      rating: c.rating,
      userRatingCount: c.userRatingCount,
    })),
  };
}

function res(json: unknown) {
  return { ok: true, status: 200, json: async () => json };
}

/** A Places stand-in. The centre lookup finds nothing, so only the address text can place a stop. */
function fakePlaces(landmarks: PlaceCandidate[], ordinary: PlaceCandidate[]) {
  const queries: string[] = [];
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    const mask = init?.headers?.["X-Goog-FieldMask"] ?? "";
    if (url.endsWith(":searchNearby")) return res(body(ordinary));
    if (mask === "places.id,places.location") return res({ places: [] });
    const q = (init?.body ? (JSON.parse(init.body) as { textQuery?: string }).textQuery : "") ?? "";
    queries.push(q);
    return res(body(q.toLowerCase().startsWith("top tourist attractions") ? landmarks : ordinary));
  };
  return { fetchImpl, queries };
}

function reqFor(destination: string, days: number, interests: string[] = []): BatchRequest {
  return {
    action: "itinerary-batch",
    context: { destination, durationDays: days, pace: "balanced", interests },
    fromDay: 1,
    dayCount: days,
    usedPlaces: [],
  };
}

function deps(extra: Partial<PlacesFirstDeps>): PlacesFirstDeps {
  return {
    hasKey: () => true,
    now: () => 1_000_000,
    logger: () => undefined,
    diagLogger: () => undefined,
    candidateCache: createCandidateCache(),
    enrichment: { config: { enabled: false, baseUrl: "", secretHeader: null } },
    ...extra,
  };
}

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.GOOGLE_PLACES_API_KEY;
  process.env.GOOGLE_PLACES_API_KEY = "unit-test-places-key";
  clearPolishMemo();
  landmarkCache.clear();
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
  else process.env.GOOGLE_PLACES_API_KEY = savedKey;
});

function allStops(r: Awaited<ReturnType<typeof runPlacesFirstBatch>>): string[] {
  return r.days.flatMap((d) => d.activities.map((a) => a.placeName ?? a.title));
}

describe("correctDestinationName", () => {
  it("fixes a one-edit typo of a known city and leaves everything else alone", () => {
    expect(correctDestinationName("duabi")).toBe("Dubai");
    expect(correctDestinationName("  Duabi ")).toBe("Dubai");
    expect(correctDestinationName("Dubai")).toBe("Dubai");
    expect(correctDestinationName("Paris")).toBe("Paris");
    expect(correctDestinationName("")).toBe("");
    expect(correctDestinationName(undefined)).toBe("");
    expect(correctDestinationName("Xyzzyville")).toBe("Xyzzyville");
  });
});

describe("pin caps", () => {
  it("allow a longer trip more must-sees than before (8 -> 14), 2 per day", () => {
    expect(MAX_PINS_PER_DAY).toBe(2);
    expect(MAX_PINS_PER_TRIP).toBe(14);
  });
});

describe("top places are always in the itinerary", () => {
  it("a Dubai trip contains the top landmarks", async () => {
    const p = fakePlaces(DUBAI_LANDMARKS, DUBAI_ORDINARY);
    const r = await runPlacesFirstBatch(reqFor("Dubai", 3), 3, deps({ fetchImpl: p.fetchImpl }));
    expect(r.source).toBe("model");
    const names = allStops(r);
    for (const n of ["Burj Khalifa", "The Dubai Mall"]) expect(names).toContain(n);
    // Earliest days first: the top two share one of the first two days.
    const early = r.days.filter((d) => d.day <= 2).flatMap((d) => d.activities.map((a) => a.placeName ?? a.title));
    expect(early).toContain("Burj Khalifa");
    expect(early).toContain("The Dubai Mall");
  });

  it("a mistyped destination ('duabi') searches landmarks under the corrected name and still finds them", async () => {
    const p = fakePlaces(DUBAI_LANDMARKS, DUBAI_ORDINARY);
    const r = await runPlacesFirstBatch(reqFor("duabi", 3), 3, deps({ fetchImpl: p.fetchImpl }));
    expect(r.source).toBe("model");
    expect(p.queries.some((q) => q === "top tourist attractions in dubai")).toBe(true);
    expect(p.queries.some((q) => q.toLowerCase().includes("duabi"))).toBe(false);
    const names = allStops(r);
    expect(names).toContain("Burj Khalifa");
    expect(names).toContain("The Dubai Mall");
  });

  it("an interest that excludes malls and towers still keeps the landmarks", async () => {
    const p = fakePlaces(DUBAI_LANDMARKS, DUBAI_ORDINARY);
    const r = await runPlacesFirstBatch(reqFor("Dubai", 3, ["museum"]), 3, deps({ fetchImpl: p.fetchImpl }));
    const names = allStops(r);
    expect(names).toContain("Burj Khalifa");
    expect(names).toContain("The Dubai Mall");
  });

  it("works the same for Paris (Eiffel Tower, Louvre)", async () => {
    const p = fakePlaces(PARIS_LANDMARKS, PARIS_ORDINARY);
    const r = await runPlacesFirstBatch(reqFor("Paris", 3), 3, deps({ fetchImpl: p.fetchImpl }));
    expect(r.source).toBe("model");
    const names = allStops(r);
    expect(names).toContain("Eiffel Tower");
    expect(names).toContain("Louvre Museum");
  });
});
