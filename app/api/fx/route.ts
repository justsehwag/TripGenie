import { NextResponse } from "next/server";
import { getRates, parseToParam } from "@/lib/currency/fx-service";

export const runtime = "nodejs";

const CACHE_CONTROL = "public, s-maxage=43200, max-age=43200, stale-while-revalidate=3600";

/**
 * GET /api/fx?to=USD[,EUR...]
 * Display-only INR exchange rates. The response is the FxResult from the
 * service: { available, base, date, provider, rates }. `provider` names the
 * source(s). When it contains "ExchangeRate-API" the UI must show the
 * attribution "Rates By Exchange Rate API" (link: https://www.exchangerate-api.com).
 * When rates are unavailable the body is { available: false } (still HTTP 200,
 * not cached long) so the client can fall back to INR.
 */
export async function GET(req: Request): Promise<Response> {
  const { searchParams } = new URL(req.url);
  const symbols = parseToParam(searchParams.get("to"));
  if (!symbols) {
    return NextResponse.json(
      { error: "Invalid 'to' parameter. Use up to 5 supported 3-letter currency codes, comma separated." },
      { status: 400 },
    );
  }
  const result = await getRates(symbols);
  return NextResponse.json(result, {
    status: 200,
    headers: {
      "Cache-Control": result.available ? CACHE_CONTROL : "public, s-maxage=300, max-age=60",
    },
  });
}
