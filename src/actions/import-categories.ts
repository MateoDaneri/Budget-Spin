"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionResult } from "@/src/actions/error-codes";
import { getCurrentSession } from "@/src/auth/session";
import { GeminiConfigError, isGeminiConfigured } from "@/src/categorize/gemini";
import { categorizeUncategorizedItauMerchants, type CategorizeRunSummary } from "@/src/categorize/run-categorize";
import { setTransactionCategory } from "@/src/db/repository";
import { setSplitwiseCategory } from "@/src/splitwise/store";

export async function setImportCategoryAction(form: FormData) {
  if (!await getCurrentSession()) redirect("/login");
  const source = form.get("source");
  const route = source === "splitwise" ? "/splitwise" : "/transactions";
  const id = Number(form.get("id"));
  const category = Number(form.get("category"));
  if ((source !== "splitwise" && source !== "transaction") || !Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(category) || category <= 0) redirect(`${route}?error=Invalid+category.`);
  try {
    if (source === "splitwise") setSplitwiseCategory(id, category);
    else setTransactionCategory(id, category);
    revalidatePath("/transactions"); revalidatePath("/splitwise");
  } catch { redirect(`${route}?error=Could+not+save+category.`); }
  redirect(route);
}

export async function setCategoryInlineAction(input: {
  source: "transaction" | "splitwise";
  id: number;
  categoryId: number;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (
    (input.source !== "splitwise" && input.source !== "transaction") ||
    !Number.isSafeInteger(input.id) ||
    input.id <= 0 ||
    !Number.isSafeInteger(input.categoryId) ||
    input.categoryId <= 0
  ) {
    return { ok: false, errorCode: "invalid-category" };
  }
  try {
    if (input.source === "splitwise") setSplitwiseCategory(input.id, input.categoryId);
    else setTransactionCategory(input.id, input.categoryId);
    revalidatePath("/");
    revalidatePath("/spending");
    revalidatePath("/commitments");
    revalidatePath("/transactions");
    revalidatePath("/plans");
    revalidatePath("/settings");
    return { ok: true };
  } catch {
    return { ok: false, errorCode: "invalid-category" };
  }
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function categorizeItauWithGeminiAction(input?: {
  month?: string;
}): Promise<ActionResult<CategorizeRunSummary>> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!isGeminiConfigured()) return { ok: false, errorCode: "gemini-not-configured" };
  if (input?.month !== undefined && !MONTH_RE.test(input.month)) {
    return { ok: false, errorCode: "invalid-date" };
  }

  try {
    const summary = await categorizeUncategorizedItauMerchants({ month: input?.month });
    revalidatePath("/");
    revalidatePath("/spending");
    revalidatePath("/commitments");
    revalidatePath("/transactions");
    return { ok: true, data: summary };
  } catch (error) {
    if (error instanceof GeminiConfigError) {
      return { ok: false, errorCode: "gemini-not-configured" };
    }
    return { ok: false, errorCode: "gemini-categorize-failed" };
  }
}
