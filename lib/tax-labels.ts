/** Pure, client-safe tax label helpers shared by the planner and the PDF. */
export type TaxStatus = "included" | "excluded-possible";

export const TAX_LABEL_INCLUDED = "incl. taxes & fees";
export const TAX_LABEL_MAY_BE_EXTRA = "taxes & fees may be extra";
export const TAX_LABEL_APPROX = "approx., taxes not confirmed";

export function hotelTaxLabel(status: TaxStatus | undefined, isEstimate: boolean): string {
  if (isEstimate) return TAX_LABEL_APPROX;
  return status === "included" ? TAX_LABEL_INCLUDED : TAX_LABEL_MAY_BE_EXTRA;
}

export function flightTaxLabel(isEstimate: boolean): string {
  return isEstimate ? TAX_LABEL_APPROX : TAX_LABEL_INCLUDED;
}
