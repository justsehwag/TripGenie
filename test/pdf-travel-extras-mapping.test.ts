import { describe, it, expect } from "vitest";
import {
  buildTravelExtras,
  NO_HOTEL_MESSAGE,
  STAY_LIVE_LABEL,
  FLIGHT_LIVE_LABEL,
  AI_ESTIMATE_LABEL,
  type BuildTravelExtrasInput,
} from "../lib/pdf-travel-extras";
import { GROUND_TRANSPORT_NOTE, NO_FLIGHTS_FOR_DATES } from "../lib/flight-availability";
import { partyFare } from "../lib/pricing";
import { toTripPricing, type TripCost } from "../lib/trip-cost-aggregate";

const tiers = { web: 0, estimate: 0, googleRange: 0, googleLevel: 0, ai: 0, none: 0, unverified: 0 };

function trip(over: Partial<TripCost> = {}): TripCost {
  return {
    days: [],
    nights: 3,
    activities: { pricedInr: 1000, rangeLowInr: 0, rangeHighInr: 0, tiers },
    flightsInr: 20000,
    stayInr: 15000,
    discountInr: 0,
    grandTotalInr: 36000,
    lowTotalInr: 0,
    highTotalInr: 0,
    coveredDays: 3,
    requestedDays: 3,
    composition: "",
    ...over,
  };
}

function input(over: Partial<BuildTravelExtrasInput> = {}): BuildTravelExtrasInput {
  return {
    live: {
      stays: [
        { name: "Pricey Inn", ratePerNight: 9000, website: "https://pricey.example" },
        { name: "Cheap Inn", ratePerNight: 3000, website: "https://cheap.example" },
      ],
      flights: [
        { farePerPerson: 9000, airlines: ["Slow Air"], flightNumbers: ["SA1"], departTime: "2025-01-02T10:00" },
        { farePerPerson: 5000, airlines: ["Fast Air"], flightNumbers: ["FA9"], departTime: "2025-01-02T08:00" },
      ],
      nights: 3,
    },
    trip: trip(),
    liveFare: { stayLive: true, flightLive: true },
    flightAvail: "available",
    noFlight: false,
    roomsCount: 1,
    travellersCount: 2,
    routeLabel: "Delhi to Goa",
    ...over,
  };
}

describe("buildTravelExtras", () => {
  it("live: picks cheapest stay and flight with live labels", () => {
    const r = buildTravelExtras(input());
    expect(r.stay).toMatchObject({
      kind: "priced",
      hotelName: "Cheap Inn",
      ratePerNightInr: 3000,
      sourceLabel: STAY_LIVE_LABEL,
      isEstimate: false,
      excludedFromTotal: false,
      totalInr: 15000,
    });
    expect(r.flight).toMatchObject({
      kind: "priced",
      route: "Delhi to Goa",
      airline: "Fast Air",
      flightNo: "FA9",
      perPersonInr: 5000,
      sourceLabel: FLIGHT_LIVE_LABEL,
      isEstimate: false,
      excludedFromTotal: false,
    });
    expect(STAY_LIVE_LABEL).toBe("Live hotel search");
    expect(FLIGHT_LIVE_LABEL).toBe("Live flight search");
  });

  it("AI estimate: labels as estimate and excluded from total when trip omits amounts", () => {
    const r = buildTravelExtras(
      input({
        liveFare: { stayLive: false, flightLive: false },
        trip: trip({ stayInr: null, flightsInr: null }),
      }),
    );
    expect(r.stay).toMatchObject({ sourceLabel: AI_ESTIMATE_LABEL, isEstimate: true, excludedFromTotal: true });
    expect(r.flight).toMatchObject({ sourceLabel: AI_ESTIMATE_LABEL, isEstimate: true, excludedFromTotal: true });
    expect(r.stayInTotalInr).toBe(0);
    expect(r.flightInTotalInr).toBe(0);
  });

  it("AI estimate counted in total when trip includes the amounts", () => {
    const r = buildTravelExtras(input({ liveFare: { stayLive: false, flightLive: false } }));
    expect(r.stay).toMatchObject({ sourceLabel: "AI estimate", isEstimate: true, excludedFromTotal: false });
    expect(r.flight).toMatchObject({ sourceLabel: "AI estimate", isEstimate: true, excludedFromTotal: false });
  });

  it("no trip: falls back to rate*nights*rooms and liveness for exclusion", () => {
    const r = buildTravelExtras(
      input({ trip: null, roomsCount: 2, liveFare: { stayLive: false, flightLive: true }, fallbackPricing: null }),
    );
    expect(r.stay).toMatchObject({ kind: "priced", totalInr: 3000 * 3 * 2, excludedFromTotal: true });
    expect(r.flight).toMatchObject({ kind: "priced", excludedFromTotal: false });
    expect(r.stayInTotalInr).toBe(0);
    expect(r.flightInTotalInr).toBe(0);
  });

  it("no hotel: returns no-hotel slot with the planner message", () => {
    const r = buildTravelExtras(input({ live: { stays: [], flights: [], nights: 3 } }));
    expect(r.stay).toEqual({ kind: "no-hotel", message: NO_HOTEL_MESSAGE });
    expect(NO_HOTEL_MESSAGE).toBe("No live hotel rate available");
  });

  it("no airport: flightAvail no-airport gives the ground transport note", () => {
    const r = buildTravelExtras(input({ flightAvail: "no-airport" }));
    expect(r.flight).toEqual({ kind: "no-airport", message: GROUND_TRANSPORT_NOTE });
  });

  it("noFlight flag gives the ground transport note even with flights loaded", () => {
    const r = buildTravelExtras(input({ noFlight: true, flightAvail: null }));
    expect(r.flight).toEqual({ kind: "no-airport", message: GROUND_TRANSPORT_NOTE });
  });

  it("no flights for the dates: flightAvail no-flights", () => {
    const r = buildTravelExtras(input({ flightAvail: "no-flights" }));
    expect(r.flight).toEqual({ kind: "no-flights-for-dates", message: NO_FLIGHTS_FOR_DATES });
  });

  it("available route with no flights loaded is not labelled no-airport", () => {
    for (const flightAvail of ["available", null] as const) {
      const r = buildTravelExtras(input({ flightAvail, live: { ...input().live, flights: [] } }));
      expect(r.flight).toEqual({ kind: "no-flights-for-dates", message: NO_FLIGHTS_FOR_DATES });
    }
  });

  it("party fare equals partyFare(perPerson, travellers)", () => {
    for (const n of [1, 2, 4, 7]) {
      const r = buildTravelExtras(input({ travellersCount: n }));
      expect(r.flight.kind).toBe("priced");
      if (r.flight.kind === "priced") {
        expect(r.flight.partyInr).toBe(partyFare(5000, n));
        expect(r.flight.partyInr).toBe(5000 * n);
      }
    }
  });

  it("in-total amounts equal toTripPricing(trip)", () => {
    const t = trip({ stayInr: 12345.6, flightsInr: 7890.4 });
    const r = buildTravelExtras(input({ trip: t }));
    expect(r.stayInTotalInr).toBe(toTripPricing(t).stay);
    expect(r.flightInTotalInr).toBe(toTripPricing(t).flight);
  });

  it("tax labels: live stay uses its taxStatus, live flight is included", () => {
    const mk = (taxStatus?: "included" | "excluded-possible") =>
      buildTravelExtras(
        input({ live: { ...input().live, stays: [{ name: "A", ratePerNight: 1000, taxStatus }] } }),
      );
    const inc = mk("included");
    expect(inc.stay).toMatchObject({ taxLabel: "incl. taxes & fees" });
    expect(inc.flight).toMatchObject({ taxLabel: "incl. taxes & fees" });
    expect(mk("excluded-possible").stay).toMatchObject({ taxLabel: "taxes & fees may be extra" });
    expect(mk(undefined).stay).toMatchObject({ taxLabel: "taxes & fees may be extra" });
  });

  it("tax labels: AI-estimate stay and flight are approx., amounts unchanged", () => {
    const base = buildTravelExtras(input({ liveFare: { stayLive: false, flightLive: false } }));
    const r = buildTravelExtras(
      input({
        liveFare: { stayLive: false, flightLive: false },
        live: { ...input().live, stays: [{ name: "Cheap Inn", ratePerNight: 3000, website: "https://cheap.example", taxStatus: "included" }] },
      }),
    );
    expect(r.stay).toMatchObject({ taxLabel: "approx., taxes not confirmed" });
    expect(r.flight).toMatchObject({ taxLabel: "approx., taxes not confirmed" });
    expect(r.stay).toMatchObject({ totalInr: 15000, ratePerNightInr: 3000 });
    expect(r.flight).toEqual(base.flight);
  });

  it("tax labels: no-data slots carry no taxLabel", () => {
    const r = buildTravelExtras(input({ live: { stays: [], flights: [], nights: 3 } }));
    expect(r.stay).not.toHaveProperty("taxLabel");
    expect(r.flight).not.toHaveProperty("taxLabel");
  });

  it("copies labels, names and amounts unchanged", () => {
    const r = buildTravelExtras(
      input({
        live: {
          stays: [{ name: "Hôtel Ünï & Spa", ratePerNight: 4321 }],
          flights: [{ farePerPerson: 6789 }],
          nights: 3,
        },
        routeLabel: "Mumbai to Zürich",
      }),
    );
    expect(r.stay).toMatchObject({ hotelName: "Hôtel Ünï & Spa", ratePerNightInr: 4321, nights: 3, rooms: 1 });
    expect(r.flight).toMatchObject({ route: "Mumbai to Zürich", perPersonInr: 6789 });
  });
});
