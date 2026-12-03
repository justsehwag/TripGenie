import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/live-data";
import { providerStore } from "@/lib/providers/serpapi-core";
import {
  flightParams,
  searchFlightFares,
  sortFlightsByFare,
  type FlightFareQuery,
  type LiveFlight,
  type ResolvedFlightQuery,
} from "@/lib/providers/serpapi-flights";

const KEY = "test-serpapi-secret-key-123";
const NOW = new Date("2026-06-01T08:00:00Z");
const QUERY: FlightFareQuery = {
  origin: "DEL",
  destination: "BOM",
  tripType: "one-way",
  departDate: "2026-07-10",
  cabin: "economy",
  adults: 1,
};

function flight(token: string, farePerPerson: number): LiveFlight {
  return {
    token,
    tokenKind: "booking",
    airlines: [],
    airlineLogo: null,
    flightNumbers: [],
    segments: [],
    departAirport: "DEL",
    departTime: "2026-07-10 08:00",
    arriveAirport: "BOM",
    arriveTime: "2026-07-10 10:00",
    durationMin: 120,
    stops: 0,
    layoverAirports: [],
    farePerPerson,
    totalFare: farePerPerson,
    priceType: null,
  };
}

function rawItinerary(token: string, price: number) {
  return {
    price,
    booking_token: token,
    total_duration: 120,
    flights: [
      {
        departure_airport: { id: "DEL", time: "2026-07-10 08:00" },
        arrival_airport: { id: "BOM", time: "2026-07-10 10:00" },
      },
    ],
  };
}

beforeEach(() => {
  process.env.SERPAPI_API_KEY = KEY;
  providerStore.clear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.SERPAPI_API_KEY;
  vi.restoreAllMocks();
});

describe("flight sort: provider params", () => {
  it('flightParams includes sort_by "2"', () => {
    const r: ResolvedFlightQuery = {
      originCode: "DEL",
      destinationCode: "BOM",
      type: 2,
      travelClass: 1,
      departDate: "2026-07-10",
      adults: 1,
      currency: "INR",
    };
    expect(flightParams(r).sort_by).toBe("2");
  });
});

describe("flight sort: sortFlightsByFare", () => {
  it("orders ascending with the cheapest first", () => {
    const out = sortFlightsByFare([flight("c", 9000), flight("a", 3000), flight("b", 5000)]);
    expect(out.map((f) => f.token)).toEqual(["a", "b", "c"]);
  });

  it("keeps ties in input order", () => {
    const out = sortFlightsByFare([flight("t1", 5000), flight("low", 1000), flight("t2", 5000), flight("t3", 5000)]);
    expect(out.map((f) => f.token)).toEqual(["low", "t1", "t2", "t3"]);
  });

  it("puts fareless offers last and drops none", () => {
    const input = [
      flight("nan", Number.NaN),
      flight("b", 5000),
      flight("inf", Number.POSITIVE_INFINITY),
      flight("a", 3000),
    ];
    const out = sortFlightsByFare(input);
    expect(out).toHaveLength(input.length);
    expect(out.map((f) => f.token)).toEqual(["a", "b", "nan", "inf"]);
  });
});

describe("flight sort: search result path", () => {
  it("returns flights[0] as the cheapest and sends sort_by=2", async () => {
    const calls: string[] = [];
    const impl: FetchLike = async (url) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          best_flights: [rawItinerary("TOKEN_PRICEY_1", 9000)],
          other_flights: [rawItinerary("TOKEN_CHEAP_1", 3000), rawItinerary("TOKEN_MID_001", 5000)],
        }),
      };
    };
    const r = await searchFlightFares(QUERY, { fetchImpl: impl, now: NOW });

    expect(r.status).toBe("live");
    expect(r.flights.map((f) => f.token)).toEqual(["TOKEN_CHEAP_1", "TOKEN_MID_001", "TOKEN_PRICEY_1"]);
    expect(r.flights[0].farePerPerson).toBe(3000);
    expect(new URL(calls[0]).searchParams.get("sort_by")).toBe("2");
  });
});
