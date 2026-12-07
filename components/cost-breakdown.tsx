import type { CostBreakdown, CostLine } from "@/lib/cost-breakdown";
import { formatInr } from "@/lib/itinerary-inr";
import { onGroundLine } from "@/lib/budget-fit";
import type { MoneyFormatter } from "@/lib/currency/format";

/** Returns the parsed URL only for http/https sources, otherwise null. */
function parseWebSource(source: string): URL | null {
  const s = source.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function Source({ source }: { source: string }) {
  if (!source.trim()) return null;
  const url = parseWebSource(source);
  return (
    <span className="cost-breakdown__source">
      {url ? (
        <a href={url.href} target="_blank" rel="noopener noreferrer">
          {url.host}
        </a>
      ) : (
        source
      )}
    </span>
  );
}

function Line({ line, fmt }: { line: CostLine; fmt?: MoneyFormatter }) {
  const priced = line.amountInr !== null;
  return (
    <li
      className={`cost-breakdown__line${priced ? "" : " cost-breakdown__line--unpriced"}${
        line.included ? "" : " cost-breakdown__line--excluded"
      }`}
      data-line-key={line.key}
    >
      <span className="cost-breakdown__label">{line.label}</span>
      <span className="cost-breakdown__formula">{line.formula}</span>
      <span className="cost-breakdown__amount">
        {priced
          ? fmt
            ? fmt.money(line.amountInr as number)
            : formatInr(line.amountInr as number)
          : "not priced"}
      </span>
      <Source source={line.source} />
      {line.taxLabel && priced ? <small className="tax-label">{line.taxLabel}</small> : null}
      {line.note ? <span className="cost-breakdown__note">{line.note}</span> : null}
    </li>
  );
}

export function CostBreakdown({
  breakdown,
  fmt,
}: {
  breakdown: CostBreakdown;
  fmt?: MoneyFormatter;
}) {
  return (
    <div className="cost-breakdown">
      <div className="cost-breakdown__head">
        <p className="cost-breakdown__travellers">{breakdown.travellersLine}</p>
        {breakdown.roomsAssumption ? (
          <p className="cost-breakdown__rooms">{breakdown.roomsAssumption}</p>
        ) : null}
      </div>
      <ul className="cost-breakdown__lines">
        {breakdown.lines.map((line, i) => (
          <Line key={`${line.key}-${i}`} line={line} fmt={fmt} />
        ))}
      </ul>
      {fmt?.mode === "local" ? (
        <p className="cost-breakdown__fx-note">Formulas are shown in INR.</p>
      ) : null}
      <p className="cost-breakdown__total">
        <span className="cost-breakdown__total-label">{breakdown.totalLabel}</span>{" "}
        <span className="cost-breakdown__total-amount">
          {fmt ? fmt.money(breakdown.totalInr, "total") : formatInr(breakdown.totalInr)}
        </span>
      </p>
      {breakdown.budget ? (
        <p className="cost-breakdown__budget" data-budget-status={breakdown.budget.status}>
          {onGroundLine(
            breakdown.budget.budgetInr,
            breakdown.budget.estimatedInr,
            fmt ? (n) => fmt.money(n, "total") : formatInr,
          )?.text}
        </p>
      ) : null}
    </div>
  );
}

export default CostBreakdown;
