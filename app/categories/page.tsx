import { redirect } from "next/navigation";
import { FORM_ERROR_MESSAGES } from "@/src/actions/error-codes";

export const dynamic = "force-dynamic";

type Props = {
  searchParams?: { error?: string } | Promise<{ error?: string }>;
};

export default async function CategoriesRedirectPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const qs = new URLSearchParams({ tab: "categories" });
  if (params.error && (Object.hasOwn(FORM_ERROR_MESSAGES, params.error) || params.error === "unexpected")) {
    qs.set("error", params.error);
  }
  redirect(`/settings?${qs.toString()}`);
}
