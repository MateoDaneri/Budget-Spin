import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

type Props = {
  searchParams?:
    | { month?: string; range?: string; currency?: string }
    | Promise<{ month?: string; range?: string; currency?: string }>;
};

export default async function LegacySpendingRedirectPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const qs = new URLSearchParams();
  if (params.month && MONTH_RE.test(params.month)) qs.set("month", params.month);
  if (params.range === "6" || params.range === "12") qs.set("range", params.range);
  const currency = params.currency?.trim().toUpperCase();
  if (currency && CURRENCY_RE.test(currency)) qs.set("currency", currency);
  const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
  redirect(`/${suffix}#spending-breakdown`);
}
