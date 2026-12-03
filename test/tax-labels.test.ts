import { describe, it, expect } from "vitest";
import {
  TAX_LABEL_INCLUDED,
  TAX_LABEL_MAY_BE_EXTRA,
  TAX_LABEL_APPROX,
  hotelTaxLabel,
  flightTaxLabel,
} from "../lib/tax-labels";

describe("tax-labels", () => {
  it("exposes the exact label strings", () => {
    expect(TAX_LABEL_INCLUDED).toBe("incl. taxes & fees");
    expect(TAX_LABEL_MAY_BE_EXTRA).toBe("taxes & fees may be extra");
    expect(TAX_LABEL_APPROX).toBe("approx., taxes not confirmed");
  });

  it("maps hotel status to labels", () => {
    expect(hotelTaxLabel("included", false)).toBe(TAX_LABEL_INCLUDED);
    expect(hotelTaxLabel("excluded-possible", false)).toBe(TAX_LABEL_MAY_BE_EXTRA);
    expect(hotelTaxLabel(undefined, false)).toBe(TAX_LABEL_MAY_BE_EXTRA);
    expect(hotelTaxLabel("included", true)).toBe(TAX_LABEL_APPROX);
    expect(hotelTaxLabel(undefined, true)).toBe(TAX_LABEL_APPROX);
  });

  it("maps flight liveness to labels", () => {
    expect(flightTaxLabel(false)).toBe(TAX_LABEL_INCLUDED);
    expect(flightTaxLabel(true)).toBe(TAX_LABEL_APPROX);
  });
});
