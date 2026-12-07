/**
 * Planner-side mapping to PdfTravelExtras (pdf-place-photos Req 10).
 *
 * Pure: no React, DOM, network or workspace imports. It only reshapes values
 * the planner already shows. It adds no pricing logic: the party fare is
 * `partyFare` (the same math as `flightOfferFare(...).party`; lib/workspace is
 * not imported because it pulls in lib/pdf), and the in-total amounts come from
 * `toTripPricing(trip)`.
 *
 * Selection mirrors components/planner.tsx (the "Why these picks" block,
 * ~line 1727-1731), where it is inline: the cheapest stay by `ratePerNight`
 * and, unless the route has no flights, the cheapest flight by `farePerPerson`.
 * Task 12.2 should switch the planner to call this function.
 */

import type { PdfFlightSlot, PdfStaySlot, PdfTravelExtras } from "./pdf";
import type { FlightAvailability } from "./flight-availability";
import { GROUND_TRANSPORT_NOTE, NO_FLIGHTS_FOR_DATES } from "./flight-availability";
import { onGroundLine } from "./budget-fit";
import { formatInr } from "./itinerary-inr";
import { partyFare } from "./pricing";
import { flightTaxLabel, hotelTaxLabel, type TaxStatus } from "./tax-labels";
import { toTripPricing, type TripCost } from "./trip-cost-aggregate";
import type { TripPricing } from "./types";

/** Label printed by the planner's cost breakdown for a live stay price (components/planner.tsx, buildCostBreakdown call). */
export const STAY_LIVE_LABEL = "Live hotel search";
/** Label printed by the planner's cost breakdown for a live flight price. */
export const FLIGHT_LIVE_LABEL = "Live flight search";
/** Planner label for a price that is not a live search result (lib/itinerary-inr.ts priceLabel "ai"). */
export const AI_ESTIMATE_LABEL = "AI estimate";
/** Planner cost breakdown text when no hotel rate exists (lib/cost-breakdown.ts). */
export const NO_HOTEL_MESSAGE = "No live hotel rate available";

/** Structural subsets so tests need not build full provider objects. */
export interface ExtrasHotel {
  name: string;
  ratePerNight: number;
  website?: string | null;
  taxStatus?: TaxStatus;
}
export interface ExtrasFlight {
  farePerPerson: number;
  departTime?: string;
  airlines?: string[];
  flightNumbers?: string[];
}

export interface BuildTravelExtrasInput {
  live: { stays: ExtrasHotel[]; flights: ExtrasFlight[]; nights: number };
  trip: TripCost | null;
  /** Fallback pricing when `trip` is null (the planner uses `state.pricing`). */
  fallbackPricing?: TripPricing | null;
  liveFare: { stayLive: boolean; flightLive: boolean };
  flightAvail: FlightAvailability | null;
  /** The planner's `noFlight` flag (flightMode === "none"). */
  noFlight: boolean;
  roomsCount: number;
  travellersCount: number;
  /** The "(origin) to (destination)" label exportPdf already builds. */
  routeLabel: string;
  /** Whole-party budget in INR. Absent means no budget: output is unchanged. */
  budgetInr?: number | null;
  /** On-ground estimate (planner trip.activities.pricedInr). Falls back to the pricing activities line. */
  onGroundEstimateInr?: number | null;
}

export function buildTravelExtras(i: BuildTravelExtrasInput): PdfTravelExtras {
  const stays = i.live.stays || [];
  const flights = i.noFlight ? [] : (i.live.flights || []);
  const bestStay = stays.length ? [...stays].sort((a, b) => a.ratePerNight - b.ratePerNight)[0] : null;
  const bestFlight = flights.length ? [...flights].sort((a, b) => a.farePerPerson - b.farePerPerson)[0] : null;
  const { trip, liveFare } = i;
  const nights = trip ? trip.nights : i.live.nights;

  const stay: PdfStaySlot = !bestStay
    ? { kind: "no-hotel", message: NO_HOTEL_MESSAGE }
    : {
        kind: "priced",
        hotelName: bestStay.name,
        ratePerNightInr: bestStay.ratePerNight,
        nights,
        rooms: i.roomsCount,
        totalInr: trip && trip.stayInr !== null
          ? Math.round(trip.stayInr)
          : Math.round(bestStay.ratePerNight * nights * i.roomsCount),
        sourceLabel: liveFare.stayLive ? STAY_LIVE_LABEL : AI_ESTIMATE_LABEL,
        isEstimate: !liveFare.stayLive,
        excludedFromTotal: trip ? trip.stayInr === null : !liveFare.stayLive,
        bookingUrl: bestStay.website ? bestStay.website : undefined,
        bookingProvider: bestStay.website ? "Hotel website" : undefined,
        taxLabel: hotelTaxLabel(bestStay.taxStatus, !liveFare.stayLive),
      };

  let flight: PdfFlightSlot;
  if (i.noFlight || i.flightAvail === "no-airport" || i.flightAvail === "no-flights") {
    flight = i.flightAvail === "no-flights"
      ? { kind: "no-flights-for-dates", message: NO_FLIGHTS_FOR_DATES }
      : { kind: "no-airport", message: GROUND_TRANSPORT_NOTE };
  } else if (!bestFlight) {
    // flightAvail already ruled out "no-airport" here (it is "available" or
    // unknown), so no loaded flight means none to show for these dates, not
    // "travel by road or rail".
    flight = { kind: "no-flights-for-dates", message: NO_FLIGHTS_FOR_DATES };
  } else {
    flight = {
      kind: "priced",
      route: i.routeLabel,
      airline: bestFlight.airlines && bestFlight.airlines.length ? bestFlight.airlines[0] : undefined,
      flightNo: bestFlight.flightNumbers && bestFlight.flightNumbers.length ? bestFlight.flightNumbers[0] : undefined,
      travelDate: bestFlight.departTime ? bestFlight.departTime : undefined,
      perPersonInr: bestFlight.farePerPerson,
      partyInr: partyFare(bestFlight.farePerPerson, i.travellersCount),
      sourceLabel: liveFare.flightLive ? FLIGHT_LIVE_LABEL : AI_ESTIMATE_LABEL,
      isEstimate: !liveFare.flightLive,
      excludedFromTotal: trip ? trip.flightsInr === null : !liveFare.flightLive,
      taxLabel: flightTaxLabel(!liveFare.flightLive),
    };
  }

  const pricing = trip ? toTripPricing(trip) : i.fallbackPricing ?? null;
  const onGroundEst =
    typeof i.onGroundEstimateInr === "number" && Number.isFinite(i.onGroundEstimateInr)
      ? i.onGroundEstimateInr
      : trip
        ? trip.activities.pricedInr
        : pricing
          ? pricing.activities
          : 0;
  // " - " separators: the PDF's WinAnsi fonts cannot encode "·".
  const budget = onGroundLine(i.budgetInr, onGroundEst, formatInr, " - ");
  return {
    stay,
    flight,
    stayInTotalInr: pricing ? pricing.stay : 0,
    flightInTotalInr: pricing ? pricing.flight : 0,
    ...(budget ? { budget: { status: budget.status, text: budget.text } } : {}),
  };
}
