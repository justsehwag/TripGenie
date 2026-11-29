import type { Activity } from "@/lib/types";
import { priceTierText } from "@/lib/price-tier-text";
import type { MoneyFormatter } from "@/lib/currency/format";

interface PriceTierLabelProps {
  activity: Activity | null | undefined;
  fmt?: MoneyFormatter;
}

/** Small badge showing which price tier a Stop's price comes from. */
export function PriceTierLabel({ activity, fmt }: PriceTierLabelProps) {
  const { tier, text, className } = priceTierText(activity, fmt);
  return (
    <span className={className} data-price-tier={tier} aria-label={text}>
      {text}
    </span>
  );
}

export default PriceTierLabel;
