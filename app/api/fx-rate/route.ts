import { NextResponse } from "next/server";
import { getCurrentSession } from "@/src/auth/session";
import { listCurrencies } from "@/src/db/repository";
import { resolveAutoFxRate, type FxDirection } from "@/src/finance/fx-resolver";

export async function GET(request: Request) {
  // Defence in depth: proxy.ts already requires a session for /api/*, but this
  // route must not depend on the proxy matcher staying correct.
  if (!(await getCurrentSession())) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const base = searchParams.get("base")?.toUpperCase();
  const quote = searchParams.get("quote")?.toUpperCase();

  if (!base || !quote) {
    return NextResponse.json({ error: "base and quote are required." }, { status: 400 });
  }

  const currencyCodes = new Set(listCurrencies().map((currency) => currency.code));

  if (!currencyCodes.has(base) || !currencyCodes.has(quote)) {
    return NextResponse.json({ error: "Unsupported configured currency pair." }, { status: 400 });
  }

  if (base === quote) {
    return NextResponse.json({ base, quote, rate: 1, date: new Date().toISOString().slice(0, 10), source: "local" });
  }

  const dateParam = searchParams.get("date");
  if (dateParam && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
    return NextResponse.json({ error: "Invalid date format." }, { status: 400 });
  }
  const dirParam = searchParams.get("direction");
  const direction: FxDirection = dirParam === "income" ? "income" : "expense";

  try {
    const rate = await resolveAutoFxRate({
      base,
      quote,
      date: dateParam ?? undefined,
      direction
    });
    return NextResponse.json(rate);
  } catch {
    // Fixed message: provider/exception details stay on the server.
    return NextResponse.json({ error: "Could not fetch FX rate." }, { status: 502 });
  }
}
