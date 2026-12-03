import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelPrompt } from "@/lib/bedrock-model";
import type { BatchRequest } from "@/lib/itinerary/batch-wire";
import { createCandidateCache, landmarkCache } from "@/lib/itinerary/candidate-search";
import { dayLimits } from "@/lib/itinerary/pace";
import {
  mergePinnedIntoPlannerDays,
  pinMustSeeStops,
  PINNED_STOP_SENTENCE,
  planPins,
  type PinCandidate,
} from "@/lib/itinerary/plan-trip";
import { runPlacesFirstBatch, type PlacesFirstDeps } from "@/lib/itinerary/places-first-batch";
import { clearPolishMemo } from "@/lib/itinerary/polish";
import { rankPlaces } from "@/lib/itinerary/popularity";
import type { DaySpec } from "@/lib/itinerary/scheduler";
import type { PlaceCandidate } from "@/lib/providers/google-places";

// ---- fixtures ---------------------------------------------------------------

function cand(id: string, name: string, lat: number, lng: number, rating: number | null, count: number | null, extra: Partial<PlaceCandidate> = {}): PlaceCandidate {
  return {
    placeId: id,
    name,
    address: "Dubai, United Arab Emirates",
    location: { lat, lng },
    rating,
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

/** Burj Khalifa and The Dubai Mall are about 520 m apart (one neighbour group). */
const DUBAI: PlaceCandidate[] = [
  cand("burj", "Burj Khalifa", 25.1972, 55.2744, 4.7, 100000),
  cand("mall", "The Dubai Mall", 25.1985, 55.2796, 4.6, 200000),
  cand("frame", "Dubai Frame", 25.2355, 55.3005, 4.5, 90000),
  cand("future", "Museum of the Future", 25.2193, 55.2819, 4.7, 45000),
  cand("souk", "Gold Souk", 25.2869, 55.2972, 4.3, 30000),
  cand("creek", "Dubai Creek Park", 25.2316, 55.3293, 4.4, 600),
  cand("small", "Quiet Garden", 25.21, 55.28, 4.8, 40),
  cand("noreview", "Unrated Lookout", 25.2, 55.3, null, null),
];

function spec(day: number, max = 4, min = 2): DaySpec {
  return {
    day,
    date: null,
    weekday: null,
    limits: { target: max - 1, min, max, partial: false },
    earliestMin: 540,
  };
}

function mustSeeOf(places: PlaceCandidate[]): PinCandidate[] {
  return rankPlaces(places).filter((p) => p.mustSee);
}

const OPTS = { maxPerDay: 2, maxPerTrip: 8 };

function ids(m: Map<number, PinCandidate[]>, day: number): string[] {
  return (m.get(day) ?? []).map((c) => c.placeId);
}

// ---- pinMustSeeStops --------------------------------------------------------

describe("pinMustSeeStops", () => {
  it("puts Burj Khalifa and The Dubai Mall on day 1 of the Dubai fixture", () => {
    const pins = pinMustSeeStops(mustSeeOf(DUBAI), [1, 2, 3, 4].map((d) => spec(d)), OPTS);
    expect(ids(pins, 1).sort()).toEqual(["burj", "mall"]);
    expect(ids(pins, 2).length).toBeGreaterThan(0);
    // Places under 500 reviews or without a review count are never must-see, so never pinned.
    const all = [...pins.values()].flat().map((c) => c.placeId);
    expect(all).not.toContain("small");
    expect(all).not.toContain("noreview");
  });

  it("never pins more than 2 per day or 8 per trip", () => {
    const many = Array.from({ length: 24 }, (_, i) =>
      cand(`p${i}`, `Landmark ${i}`, 25 + i * 0.1, 55 + i * 0.1, 4.5, 5000 - i),
    );
    const days = Array.from({ length: 10 }, (_, i) => spec(i + 1, 5, 3));
    const pins = pinMustSeeStops(mustSeeOf(many), days, OPTS);
    for (const list of pins.values()) expect(list.length).toBeLessThanOrEqual(2);
    expect([...pins.values()].flat().length).toBe(8);
    // Earliest days first.
    expect([...pins.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  it("counts pins from earlier batches against the trip limit", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      cand(`q${i}`, `Sight ${i}`, 25 + i * 0.1, 55 + i * 0.1, 4.5, 5000 - i),
    );
    const pins = pinMustSeeStops(mustSeeOf(many), [spec(4, 5, 3), spec(5, 5, 3)], { ...OPTS, alreadyPinned: 7 });
    expect([...pins.values()].flat().length).toBe(1);
  });

  it("never exceeds a day's stop limit and leaves the planner a slot when the day allows more than 2", () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      cand(`r${i}`, `Spot ${i}`, 25 + i * 0.1, 55 + i * 0.1, 4.5, 5000 - i),
    );
    const pins = pinMustSeeStops(mustSeeOf(many), [spec(1, 1, 1), spec(2, 2, 1), spec(3, 3, 1)], OPTS);
    expect(ids(pins, 1).length).toBe(1);
    expect(ids(pins, 2).length).toBe(2);
    expect(ids(pins, 3).length).toBe(2); // 3 allowed, 1 left for the model
    for (const [d, max] of [[1, 1], [2, 2], [3, 3]] as const) expect(ids(pins, d).length).toBeLessThanOrEqual(max);
  });

  it("uses the real pace limits of the day", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      cand(`s${i}`, `Stop ${i}`, 25 + i * 0.1, 55 + i * 0.1, 4.5, 5000 - i),
    );
    const days: DaySpec[] = [1, 2, 3].map((d) => ({ ...spec(d), limits: dayLimits("relaxed", d, 3) }));
    const pins = pinMustSeeStops(mustSeeOf(many), days, OPTS);
    for (const d of days) expect(ids(pins, d.day).length).toBeLessThanOrEqual(d.limits.max);
  });

  it("keeps neighbours together and splits an oversized group by rank, never across days", () => {
    // Three places within 600 m (one group), plus two far singles.
    const group = [
      cand("g1", "Plaza One", 25.2, 55.27, 4.8, 90000),
      cand("g2", "Plaza Two", 25.2, 55.272, 4.7, 80000),
      cand("g3", "Plaza Three", 25.2, 55.274, 4.6, 70000),
    ];
    const far = [cand("f1", "Far One", 25.5, 55.5, 4.4, 20000), cand("f2", "Far Two", 25.7, 55.7, 4.3, 10000)];
    const pins = pinMustSeeStops(mustSeeOf([...group, ...far]), [1, 2, 3].map((d) => spec(d)), OPTS);
    expect(ids(pins, 1)).toEqual(["g1", "g2"]);
    const rest = [...pins.entries()].filter(([d]) => d !== 1).flatMap(([, l]) => l.map((c) => c.placeId));
    expect(rest).not.toContain("g3");
    expect(rest.sort()).toEqual(["f1", "f2"]);
  });

  it("moves a group to a later day when the first day has no room for all of it", () => {
    const a = [cand("a1", "A One", 25.1, 55.1, 4.9, 90000), cand("a2", "A Two", 25.3, 55.3, 4.9, 80000)];
    const g = [cand("b1", "B One", 25.2, 55.2, 4.5, 50000), cand("b2", "B Two", 25.2, 55.2005, 4.5, 40000)];
    const pins = pinMustSeeStops(mustSeeOf([...a, ...g]), [spec(1, 4, 2), spec(2, 4, 2), spec(3, 4, 2)], {
      ...OPTS,
      maxPerDay: 2,
    });
    // a1 and a2 are singles on day 1 (2 slots); the B pair stays together on day 2.
    expect(ids(pins, 1)).toEqual(["a1", "a2"]);
    expect(ids(pins, 2).sort()).toEqual(["b1", "b2"]);
  });

  it("pins each place once across the trip, even when the input repeats it", () => {
    const list = mustSeeOf(DUBAI);
    const pins = pinMustSeeStops([...list, ...list], [1, 2, 3, 4].map((d) => spec(d)), OPTS);
    const all = [...pins.values()].flat().map((c) => c.placeId);
    expect(new Set(all).size).toBe(all.length);
  });

  it("skips places that do not fit the day, restaurants and places without coordinates", () => {
    const list = mustSeeOf([
      cand("closed", "Closed Today", 25.1, 55.1, 4.9, 90000),
      cand("food", "Famous Grill", 25.2, 55.2, 4.8, 80000, { primaryType: "restaurant", types: ["restaurant"] }),
      cand("ok", "Open Sight", 25.3, 55.3, 4.5, 50000),
    ]);
    const pins = pinMustSeeStops(list, [spec(1), spec(2)], {
      ...OPTS,
      fits: (_d, ordered) => !ordered.some((c) => c.placeId === "closed"),
    });
    expect([...pins.values()].flat().map((c) => c.placeId)).toEqual(["ok"]);
  });

  it("is total on garbage", () => {
    expect(pinMustSeeStops(undefined as never, undefined as never, undefined as never).size).toBe(0);
    expect(pinMustSeeStops([], [spec(1)], OPTS).size).toBe(0);
  });
});

describe("planPins", () => {
  it("returns only the pins of this request's days, counting used must-sees", () => {
    const tripSpecs = [1, 2, 3, 4].map((d) => spec(d));
    const all = planPins({
      pool: DUBAI,
      kept: DUBAI,
      tripSpecs,
      usedKeys: new Set(),
      batchDays: [1, 2, 3, 4],
    });
    expect(ids(all, 1).sort()).toEqual(["burj", "mall"]);

    const later = planPins({
      pool: DUBAI,
      kept: DUBAI.filter((c) => c.placeId !== "burj" && c.placeId !== "mall"),
      tripSpecs: tripSpecs.slice(2),
      usedKeys: new Set(["burj khalifa", "the dubai mall"]),
      batchDays: [3, 4],
    });
    expect([...later.keys()].every((d) => d >= 3)).toBe(true);
    const laterIds = [...later.values()].flat().map((c) => c.placeId);
    expect(laterIds).not.toContain("burj");
    expect(laterIds).not.toContain("mall");
  });

  it("gives no pins without must-see places", () => {
    const quiet = [cand("x", "Quiet Spot", 25.2, 55.2, 4.5, 100)];
    const pins = planPins({ pool: quiet, kept: quiet, tripSpecs: [spec(1)], usedKeys: new Set(), batchDays: [1] });
    expect(pins.size).toBe(0);
  });
});

// ---- mergePinnedIntoPlannerDays --------------------------------------------

describe("mergePinnedIntoPlannerDays", () => {
  const sentence = "A fine place.";
  const raw = (days: Array<{ day: number; ids: string[] }>) => ({
    days: days.map((d) => ({
      day: d.day,
      startTime: "09:00",
      title: `Day ${d.day}`,
      stops: d.ids.map((placeId) => ({ placeId, sentence })),
    })),
  });
  const pinned = (m: Array<[number, string[]]>) =>
    new Map(m.map(([d, list]) => [d, list.map((id) => DUBAI.find((c) => c.placeId === id) as PlaceCandidate)] as const));
  const stopIds = (out: unknown, day: number): string[] =>
    ((out as { days: Array<{ day: number; stops: Array<{ placeId: string }> }> }).days.find((d) => d.day === day)?.stops ?? []).map(
      (s) => s.placeId,
    );

  it("adds the pinned stops to the planner's extra stops", () => {
    const out = mergePinnedIntoPlannerDays(raw([{ day: 1, ids: ["souk"] }]), pinned([[1, ["burj", "mall"]]]), DUBAI);
    expect(stopIds(out, 1).sort()).toEqual(["burj", "mall", "souk"]);
    const added = (out as { days: Array<{ stops: Array<{ placeId: string; sentence: string }> }> }).days[0].stops.find(
      (s) => s.placeId === "burj",
    );
    expect(added?.sentence).toBe(PINNED_STOP_SENTENCE);
  });

  it("inserts a pinned stop next to its geographic neighbour", () => {
    // Planner order: Dubai Frame (north), Gold Souk (far north). Burj is south of both: it goes first.
    const out = mergePinnedIntoPlannerDays(raw([{ day: 1, ids: ["frame", "souk"] }]), pinned([[1, ["burj"]]]), DUBAI);
    expect(stopIds(out, 1)).toEqual(["burj", "frame", "souk"]);
    // A stop between two others goes between them.
    const mid = mergePinnedIntoPlannerDays(raw([{ day: 1, ids: ["burj", "souk"] }]), pinned([[1, ["frame"]]]), DUBAI);
    expect(stopIds(mid, 1)).toEqual(["burj", "frame", "souk"]);
  });

  it("drops planner stops that are not candidates, repeat a pinned stop, or repeat across days", () => {
    const out = mergePinnedIntoPlannerDays(
      raw([
        { day: 1, ids: ["invented", "burj", "frame"] },
        { day: 2, ids: ["frame", "souk", "mall"] },
      ]),
      pinned([[1, ["burj"]], [2, ["mall"]]]),
      DUBAI,
    );
    expect(stopIds(out, 1).sort()).toEqual(["burj", "frame"]);
    expect(stopIds(out, 2).sort()).toEqual(["mall", "souk"]);
    const all = [...stopIds(out, 1), ...stopIds(out, 2)];
    expect(new Set(all).size).toBe(all.length);
    expect(all).not.toContain("invented");
  });

  it("puts a pinned stop first when it has no coordinates to order by, and keeps other fields", () => {
    const noLoc = { ...DUBAI[0], location: { lat: Number.NaN, lng: Number.NaN } };
    const out = mergePinnedIntoPlannerDays(raw([{ day: 1, ids: ["frame"] }]), new Map([[1, [noLoc]]]), [noLoc, DUBAI[2]]) as {
      days: Array<{ title: string; startTime: string; stops: Array<{ placeId: string }> }>;
    };
    expect(out.days[0].stops.map((s) => s.placeId)).toEqual(["burj", "frame"]);
    expect(out.days[0].title).toBe("Day 1");
    expect(out.days[0].startTime).toBe("09:00");
  });

  it("returns the answer untouched without pins or for a non-plan", () => {
    const r = raw([{ day: 1, ids: ["invented"] }]);
    expect(mergePinnedIntoPlannerDays(r, new Map(), DUBAI)).toBe(r);
    expect(mergePinnedIntoPlannerDays("nope", pinned([[1, ["burj"]]]), DUBAI)).toBe("nope");
    expect(mergePinnedIntoPlannerDays(null, pinned([[1, ["burj"]]]), DUBAI)).toBe(null);
  });
});

// ---- end to end through runPlacesFirstBatch ---------------------------------

const TEST_KEY = "unit-test-places-key";
const CENTRE = { lat: 25.2048, lng: 55.2708 };

const SIGHTS = [
  ...DUBAI.filter((c) => c.placeId !== "souk" && c.placeId !== "frame"),
  cand("hist", "Al Fahidi Historical Neighbourhood", 25.2637, 55.2972, 4.5, 12000),
  cand("beach", "Kite Beach Promenade", 25.2, 55.2, 4.6, 9000),
  cand("marina", "Dubai Marina Walk", 25.0805, 55.1403, 4.6, 70000),
  cand("mosque", "Jumeirah Mosque Visit", 25.2336, 55.2656, 4.6, 15000),
  cand("park", "Zabeel Park Gardens", 25.2417, 55.3025, 4.4, 8000),
  cand("souk2", "Spice Souk Lanes", 25.2698, 55.2976, 4.2, 7000),
].map((c) => ({ ...c, address: "Dubai, United Arab Emirates" }));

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

function res(status: number, json: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => json };
}

function dubaiFetch(landmarks: PlaceCandidate[]) {
  const queries: string[] = [];
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    const mask = init?.headers?.["X-Goog-FieldMask"] ?? "";
    if (url.endsWith(":searchNearby")) return res(200, body(SIGHTS));
    if (mask === "places.id,places.location") {
      return res(200, { places: [{ id: "centre", location: { latitude: CENTRE.lat, longitude: CENTRE.lng } }] });
    }
    const q = (init?.body ? (JSON.parse(init.body) as { textQuery?: string }).textQuery : "") ?? "";
    queries.push(q);
    return res(200, body(q.toLowerCase().startsWith("top tourist attractions") ? landmarks : SIGHTS));
  };
  return { fetchImpl, queries };
}

const REQ: BatchRequest = {
  action: "itinerary-batch",
  context: { destination: "Dubai", durationDays: 3, pace: "balanced", interests: [] },
  fromDay: 1,
  dayCount: 3,
  usedPlaces: [],
};

function deps(extra: Partial<PlacesFirstDeps> = {}): PlacesFirstDeps {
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
  process.env.GOOGLE_PLACES_API_KEY = TEST_KEY;
  clearPolishMemo();
  landmarkCache.clear();
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
  else process.env.GOOGLE_PLACES_API_KEY = savedKey;
});

function stopNames(r: Awaited<ReturnType<typeof runPlacesFirstBatch>>, day: number): string[] {
  return (r.days.find((d) => d.day === day)?.activities ?? []).map((a) => a.placeName ?? a.title);
}

describe("runPlacesFirstBatch must-see pinning", () => {
  it("searches landmarks once and puts Burj Khalifa and The Dubai Mall on day 1 (deterministic plan)", async () => {
    const places = dubaiFetch(DUBAI.slice(0, 5));
    const r = await runPlacesFirstBatch(REQ, 3, deps({ fetchImpl: places.fetchImpl }));
    expect(r.source).toBe("model");
    expect(places.queries.filter((q) => q.startsWith("top tourist attractions in dubai")).length).toBe(1);
    const day1 = stopNames(r, 1);
    expect(day1).toContain("Burj Khalifa");
    expect(day1).toContain("The Dubai Mall");
    const all = r.days.flatMap((d) => d.activities.map((a) => a.placeName ?? a.title));
    expect(new Set(all).size).toBe(all.length);
  });

  it("keeps the pins when the planner returns only the extra stops, and lists them as pinned in the prompt", async () => {
    const places = dubaiFetch(DUBAI.slice(0, 5));
    const prompts: ModelPrompt[] = [];
    const invokeModel = async (p: ModelPrompt): Promise<string> => {
      prompts.push(p);
      const input = JSON.parse(p.user) as {
        days: Array<{ day: number; earliestStart: string; minStops: number; pinnedPlaceIds?: string[] }>;
        candidates: Array<{ placeId: string; primaryType: string | null }>;
      };
      const pinnedAll = new Set(input.days.flatMap((d) => d.pinnedPlaceIds ?? []));
      const pool = input.candidates.filter((c) => c.primaryType !== "restaurant" && !pinnedAll.has(c.placeId));
      let next = 0;
      return JSON.stringify({
        days: input.days.map((d) => ({
          day: d.day,
          startTime: d.earliestStart,
          title: `Plan day ${d.day}`,
          stops: pool
            .slice(next, (next += Math.max(0, d.minStops - (d.pinnedPlaceIds?.length ?? 0))))
            .map((c) => ({ placeId: c.placeId, sentence: "A good place to spend a relaxed while." })),
        })),
      });
    };
    const r = await runPlacesFirstBatch(REQ, 3, deps({ fetchImpl: places.fetchImpl, invokeModel }));
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    const first = JSON.parse(prompts[0].user) as { days: Array<{ day: number; pinnedPlaceIds?: string[] }> };
    expect(first.days.find((d) => d.day === 1)?.pinnedPlaceIds?.sort()).toEqual(["burj", "mall"]);
    const day1 = stopNames(r, 1);
    expect(day1).toContain("Burj Khalifa");
    expect(day1).toContain("The Dubai Mall");
    const all = r.days.flatMap((d) => d.activities.map((a) => a.placeName ?? a.title));
    expect(new Set(all).size).toBe(all.length);
  });

  it("behaves as before when the landmark search returns nothing and no place is must-see", async () => {
    const quiet = SIGHTS.map((c) => ({ ...c, userRatingCount: 100 }));
    const fetchImpl = async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      const mask = init?.headers?.["X-Goog-FieldMask"] ?? "";
      if (mask === "places.id,places.location") {
        return res(200, { places: [{ id: "centre", location: { latitude: CENTRE.lat, longitude: CENTRE.lng } }] });
      }
      const q = (init?.body ? (JSON.parse(init.body) as { textQuery?: string }).textQuery : "") ?? "";
      if (url.endsWith(":searchNearby")) return res(200, body(quiet));
      return q.toLowerCase().startsWith("top tourist attractions") ? res(200, { places: [] }) : res(200, body(quiet));
    };
    const r = await runPlacesFirstBatch(REQ, 3, deps({ fetchImpl }));
    expect(r.source).toBe("model");
    expect(r.days.length).toBeGreaterThanOrEqual(1);
  });
});

// ---- planner failure: the deterministic plan is the fallback ----------------

describe("runPlacesFirstBatch fallback (planner fails)", () => {
  const failures: Array<[string, PlacesFirstDeps["invokeModel"]]> = [
    ["throws", async () => { throw new Error("model down"); }],
    ["returns invalid output", async () => "not json at all"],
    ["returns an empty plan", async () => JSON.stringify({ days: [] })],
  ];

  for (const [label, invokeModel] of failures) {
    it(`still puts Burj Khalifa and The Dubai Mall on day 1 within stop limits when the planner ${label}`, async () => {
      const places = dubaiFetch(DUBAI.slice(0, 5));
      const r = await runPlacesFirstBatch(REQ, 3, deps({ fetchImpl: places.fetchImpl, invokeModel }));
      expect(r.source).toBe("model");
      const day1 = stopNames(r, 1);
      expect(day1).toContain("Burj Khalifa");
      expect(day1).toContain("The Dubai Mall");
      for (const d of r.days) {
        expect(d.activities.length).toBeLessThanOrEqual(dayLimits("balanced", d.day, 3).max);
      }
      const all = r.days.flatMap((d) => d.activities.map((a) => a.placeName ?? a.title));
      expect(new Set(all).size).toBe(all.length);
    });
  }
});
