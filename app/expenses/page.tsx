import { redirect } from "next/navigation";
import { FORM_ERROR_MESSAGES } from "@/src/actions/error-codes";

export const dynamic = "force-dynamic";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

type Props = {
  searchParams?: { month?: string; error?: string } | Promise<{ month?: string; error?: string }>;
};

export default async function ExpensesRedirectPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const qs = new URLSearchParams({ tab: "auto" });
  if (params.month && MONTH_RE.test(params.month)) qs.set("month", params.month);
  if (params.error && (Object.hasOwn(FORM_ERROR_MESSAGES, params.error) || params.error === "unexpected")) {
    qs.set("error", params.error);
  }
  redirect(`/commitments?${qs.toString()}`);
}
