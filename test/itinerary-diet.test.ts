import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dietKind,
  dietPlannerRule,
  dietQueries,
  filterForDiet,
  promoteVegMeals,
  unsuitableForDiet,
} from "@/lib/itinerary/diet";
import { buildPlannerInput, buildPlannerPrompt, buildRepairPrompt } from "@/lib/itinerary/planner";
import { mealKind } from "@/lib/itinerary/scheduler";
import { createCandidateCache } from "@/lib/itinerary/candidate-search";
import type { BatchRequest } from "@/lib/itinerary/batch-wire";
import { runPlacesFirstBatch, type PlacesFirstDeps } from "@/lib/itinerary/places-first-batch";
import type { PlaceCandidate } from "@/lib/providers/google-places";

function cand(name: string, primaryType = "restaurant", types: string[] = [primaryType], rating = 4.4): PlaceCandidate {
  return {
    placeId: `id-${name}`,
    name,
    address: "Main Road",
    location: { lat: 25.2, lng: 55.27 },
    rating,
    userRatingCount: 500,
    hours: null,
    utcOffsetMinutes: null,
    types: [...types, "establishment"],
    primaryType,
    businessStatus: "OPERATIONAL",
    googleMapsUri: null,
    photos: [],
  };
}

describe("dietKind", () => {
  it("reads the values the chat stores", () => {
    for (const v of ["Vegetarian", "vegetarian", "veg", "VEG", "pure veg", "Pure-Veg", "Jain", "jain food", "vegetarian, no onion"]) {
      expect(dietKind(v)).toBe("vegetarian");
    }
    expect(dietKind("Vegan")).toBe("vegan");
    expect(dietKind("vegan")).toBe("vegan");
  });
  it("is null for no diet, no preference, halal and non-veg", () => {
    for (const v of [undefined, null, "", "No preference", "Halal", "gluten-free", "non-veg", "Non Vegetarian", "nonveg", 5]) {
      expect(dietKind(v)).toBeNull();
    }
  });
});

describe("meal filter", () => {
  const meat = ["Al Mallah Shawarma", "Pierchic Seafood", "Gaucho Steakhouse", "Texas BBQ Pit", "Fish Market Grill House", "Burger Joint", "Sushi Zen", "Crab Shack", "Kebab Factory", "Korean BBQ Palace", "Lobster House"];
  const fine = ["Ravi Restaurant", "Saravana Bhavan", "Fisherman Wharf Kitchen", "Woodlands Pure Veg", "Cafe Bhonsle"];

  it("drops meat and seafood restaurants for vegetarian and vegan", () => {
    for (const diet of ["vegetarian", "Vegan"]) {
      const kept = filterForDiet([...meat, ...fine].map((n) => cand(n)), diet).map((c) => c.name);
      expect(kept).toEqual(fine);
    }
  });
  it("drops by Places type when the name is neutral", () => {
    expect(unsuitableForDiet(cand("The Table", "steak_house", ["steak_house", "restaurant"]), "vegetarian")).toBe(true);
    expect(unsuitableForDiet(cand("Blue Water", "seafood_restaurant"), "vegetarian")).toBe(true);
  });
  it("keeps a vegetarian-typed place even when its name has a meat word, but not a 'non veg' one", () => {
    expect(unsuitableForDiet(cand("Fish Free Cafe", "vegetarian_restaurant"), "vegetarian")).toBe(false);
    expect(unsuitableForDiet(cand("Veg and Non Veg Kitchen"), "vegetarian")).toBe(true);
  });
  it("leaves attractions with meat words alone", () => {
    const crab = cand("Crab Island Lookout", "tourist_attraction", ["tourist_attraction"]);
    expect(unsuitableForDiet(crab, "vegetarian")).toBe(false);
  });
  it("drops dairy-led places for vegan only", () => {
    const ice = cand("Naturals Ice Cream", "ice_cream_shop", ["ice_cream_shop"]);
    expect(unsuitableForDiet(ice, "vegan")).toBe(true);
    expect(unsuitableForDiet(ice, "vegetarian")).toBe(false);
  });
  it("is a no-op with no diet or a non-veg diet", () => {
    const list = meat.map((n) => cand(n));
    expect(filterForDiet(list, undefined)).toHaveLength(list.length);
    expect(filterForDiet(list, "non-veg")).toHaveLength(list.length);
    expect(filterForDiet(list, "Halal")).toHaveLength(list.length);
  });
});

describe("meal ranking", () => {
  it("moves veg-named and vegetarian-typed meals first, only in meal positions", () => {
    const sight = cand("Old Fort", "tourist_attraction", ["tourist_attraction"]);
    const a = cand("Ravi Restaurant");
    const b = cand("Pure Veg Bhavan");
    const c = cand("Green Leaf", "vegetarian_restaurant");
    const out = promoteVegMeals([a, sight, b, c], "vegetarian", mealKind);
    expect(out.map((x) => x.name)).toEqual(["Pure Veg Bhavan", "Old Fort", "Green Leaf", "Ravi Restaurant"]);
  });
  it("keeps the order with no diet", () => {
    const list = [cand("A"), cand("Pure Veg B")];
    expect(promoteVegMeals(list, undefined, mealKind).map((x) => x.name)).toEqual(["A", "Pure Veg B"]);
  });
  it("treats vegetarian_restaurant and vegan_restaurant as meal stops", () => {
    expect(mealKind(cand("X", "vegetarian_restaurant"))).toBe(true);
    expect(mealKind(cand("X", "vegan_restaurant"))).toBe(true);
  });
});

describe("diet queries and planner rule", () => {
  it("adds vegetarian restaurant queries only for a vegetarian-type diet", () => {
    expect(dietQueries("Dubai", "Vegetarian")).toEqual(["vegetarian restaurants in Dubai", "pure veg restaurants in Dubai"]);
    expect(dietQueries("Dubai", "vegan")[0]).toBe("vegan restaurants in Dubai");
    expect(dietQueries("Dubai", "No preference")).toEqual([]);
    expect(dietQueries("Dubai", undefined)).toEqual([]);
  });
  it("puts the diet rule in the planner prompt only when a diet is set", () => {
    const specs = [{ day: 1, date: null, weekday: null, limits: { min: 2, max: 4, target: 3 }, earliestMin: 540 }] as never;
    const withDiet = buildPlannerInput(specs, [cand("Ravi Restaurant")], "Dubai", "Vegetarian");
    const without = buildPlannerInput(specs, [cand("Ravi Restaurant")], "Dubai", "No preference");
    expect(dietPlannerRule("Vegetarian")).toContain("vegetarian");
    expect(buildPlannerPrompt(withDiet, { timeoutMs: 1000 }).system).toContain("must suit a vegetarian diet");
    expect(buildRepairPrompt(withDiet, { reason: "shape" } as never, { timeoutMs: 1000 }).system).toContain("must suit a vegetarian diet");
    expect(buildPlannerPrompt(without, { timeoutMs: 1000 }).system).not.toContain("diet");
    expect(without.diet).toBeUndefined();
  });
});

// ---- batch with a fake Places pool -----------------------------------------

const CENTRE = { lat: 25.2048, lng: 55.2708 };
interface Spec {
  id: string;
  name: string;
  type: string;
  rating: number;
}
const SIGHTS: Spec[] = ["Dubai Frame View", "Al Fahidi Fort Quarter", "Dubai Museum Hall", "Creek Park Gardens", "Jumeirah Beach Walk", "Gold Souk Lane", "Spice Souk Lane", "Heritage Village"].map((n, i) => ({
  id: `s${i}`,
  name: n,
  type: "tourist_attraction",
  rating: 4.5,
}));
const MEAT: Spec[] = ["Al Mallah Shawarma", "Pierchic Seafood", "Gaucho Steakhouse"].map((n, i) => ({ id: `m${i}`, name: n, type: "restaurant", rating: 4.9 }));
const RAVI: Spec = { id: "r1", name: "Ravi Restaurant", type: "restaurant", rating: 4.3 };
const SARAVANA: Spec = { id: "r2", name: "Saravana Bhavan", type: "restaurant", rating: 4.2 };

function place(s: Spec, i: number) {
  return {
    id: s.id,
    displayName: { text: s.name },
    formattedAddress: "Main Road, Dubai, United Arab Emirates",
    location: { latitude: CENTRE.lat + (i % 7) * 0.004, longitude: CENTRE.lng + (i % 5) * 0.004 },
    businessStatus: "OPERATIONAL",
    types: [s.type, "point_of_interest", "establishment"],
    primaryType: s.type,
    rating: s.rating,
    userRatingCount: 2000,
  };
}
const res = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
type Fetch = NonNullable<PlacesFirstDeps["fetchImpl"]>;

function fakePlaces(queries: string[]): Fetch {
  return async (url, init) => {
    const mask = init?.headers?.["X-Goog-FieldMask"] ?? "";
    const payload = init?.body ? (JSON.parse(init.body) as { textQuery?: string }) : {};
    if (url.endsWith(":searchNearby")) return res({ places: SIGHTS.map(place) });
    if (mask === "places.id,places.location") {
      return res({ places: [{ id: "centre", location: { latitude: CENTRE.lat, longitude: CENTRE.lng } }] });
    }
    const q = (payload.textQuery ?? "").toLowerCase();
    queries.push(q);
    if (/vegetarian|pure veg/.test(q)) return res({ places: [SARAVANA, RAVI].map(place) });
    return res({ places: [...SIGHTS, ...MEAT, RAVI].map(place) });
  };
}

function req(diet?: string): BatchRequest {
  return {
    action: "itinerary-batch",
    context: { destination: "Dubai", durationDays: 3, pace: "balanced", interests: [], ...(diet ? { diet } : {}) },
    fromDay: 1,
    dayCount: 3,
    usedPlaces: [],
  };
}

function deps(fetchImpl: Fetch): PlacesFirstDeps {
  return {
    hasKey: () => true,
    now: () => 1_000_000,
    logger: () => undefined,
    diagLogger: () => undefined,
    candidateCache: createCandidateCache(),
    fetchImpl,
    enrichment: { config: { enabled: false, baseUrl: "", secretHeader: null } },
  };
}

describe("places-first batch with a vegetarian diet", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.GOOGLE_PLACES_API_KEY;
    process.env.GOOGLE_PLACES_API_KEY = "unit-test-places-key";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
    else process.env.GOOGLE_PLACES_API_KEY = saved;
  });

  const MEAT_NAMES = ["Al Mallah Shawarma", "Pierchic Seafood", "Gaucho Steakhouse"];
  const titles = (r: Awaited<ReturnType<typeof runPlacesFirstBatch>>): string =>
    JSON.stringify(r.days.flatMap((d) => d.activities));

  it("lists no meat or seafood place, searches vegetarian restaurants, and still builds days", async () => {
    const queries: string[] = [];
    const r = await runPlacesFirstBatch(req("Vegetarian"), 3, deps(fakePlaces(queries)));
    expect(r.days.length).toBeGreaterThanOrEqual(1);
    const text = titles(r);
    for (const n of MEAT_NAMES) expect(text).not.toContain(n);
    expect(queries).toContain("vegetarian restaurants in dubai");
    expect(queries).toContain("pure veg restaurants in dubai");
  });

  it("control: with no diet the high-rated meat places are listed and no veg query is sent", async () => {
    const queries: string[] = [];
    const r = await runPlacesFirstBatch(req(), 3, deps(fakePlaces(queries)));
    const text = titles(r);
    expect(MEAT_NAMES.some((n) => text.includes(n))).toBe(true);
    expect(queries.some((q) => /vegetarian|pure veg/.test(q))).toBe(false);
  });
});
