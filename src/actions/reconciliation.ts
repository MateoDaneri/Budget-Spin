"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getCurrentSession } from "@/src/auth/session";
import { FormError, reconciliationErrorCode } from "@/src/actions/error-codes";
import {
  confirmPair,
  confirmSettlementLink,
  removePairConfirmation,
  removeSettlementLink,
  setPairExclusion,
  setSettlementExclusion
} from "@/src/splitwise/store";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Only ids and the month come from the form; amounts are always re-read from the database. */
function pairFields(form: FormData) {
  return { bank: Number(form.get("bank")), shared: Number(form.get("shared")), month: String(form.get("month") ?? "") };
}

export async function setPairExclusionAction(form: FormData) {
  if (!await getCurrentSession()) redirect("/login");
  const { bank, shared, month } = pairFields(form);
  const choice = form.get("exclude");
  if (choice !== "yes" && choice !== "no") redirect("/");
  const excluded = choice === "yes";
  if (!MONTH.test(month)) redirect("/");
  try { setPairExclusion(bank, shared, excluded); revalidatePath("/"); }
  catch (error) { redirect(`/?month=${month}&reconciliation=${reconciliationErrorCode(error)}#actual-spending`); }
  redirect(`/?month=${month}#actual-spending`);
}

/** "Same expense": stores a manual pair after server-side checks (see `confirmPair`). */
export async function confirmPairAction(form: FormData) {
  if (!await getCurrentSession()) redirect("/login");
  const { bank, shared, month } = pairFields(form);
  if (!MONTH.test(month)) redirect("/");
  try { confirmPair(bank, shared, month); revalidatePath("/"); }
  catch (error) { redirect(`/?month=${month}&reconciliation=${reconciliationErrorCode(error)}#actual-spending`); }
  redirect(`/?month=${month}#actual-spending`);
}

/** "Undo": removes a manual pair. */
export async function undoPairConfirmationAction(form: FormData) {
  if (!await getCurrentSession()) redirect("/login");
  const { bank, shared, month } = pairFields(form);
  if (!MONTH.test(month)) redirect("/");
  try { removePairConfirmation(bank, shared); revalidatePath("/"); }
  catch (error) { redirect(`/?month=${month}&reconciliation=${reconciliationErrorCode(error)}#actual-spending`); }
  redirect(`/?month=${month}#actual-spending`);
}

export async function confirmPairInlineAction(input: {
  bankId: number;
  splitwiseId: number;
  month: string;
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!MONTH.test(input.month)) return { ok: false, errorCode: "unexpected" };
  try {
    confirmPair(input.bankId, input.splitwiseId, input.month);
    revalidatePath("/");
    revalidatePath("/transactions");
    revalidatePath("/commitments");
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: reconciliationErrorCode(error) };
  }
}

export async function setPairExclusionInlineAction(input: {
  bankId: number;
  splitwiseId: number;
  excluded: boolean;
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    setPairExclusion(input.bankId, input.splitwiseId, input.excluded);
    revalidatePath("/");
    revalidatePath("/transactions");
    revalidatePath("/commitments");
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: reconciliationErrorCode(error) };
  }
}

export async function undoPairConfirmationInlineAction(input: {
  bankId: number;
  splitwiseId: number;
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    removePairConfirmation(input.bankId, input.splitwiseId);
    revalidatePath("/");
    revalidatePath("/transactions");
    revalidatePath("/commitments");
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: reconciliationErrorCode(error) };
  }
}

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export async function confirmSettlementLinkInlineAction(input: {
  bankId: number;
  splitwiseId: number;
  recipientName?: string;
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!input || typeof input !== "object") return { ok: false, errorCode: "unexpected" };
  if (!isPositiveId(input.bankId) || !isPositiveId(input.splitwiseId)) {
    return { ok: false, errorCode: "not-found" };
  }
  let cleanedName: string | undefined;
  if (input.recipientName !== undefined) {
    if (typeof input.recipientName !== "string") return { ok: false, errorCode: "invalid-contact" };
    cleanedName = input.recipientName.trim();
    if (cleanedName.length > 80) return { ok: false, errorCode: "invalid-contact" };
  }
  try {
    confirmSettlementLink(input.bankId, input.splitwiseId, cleanedName);
    revalidatePath("/");
    revalidatePath("/plan-vs-actual");
    revalidatePath("/transactions");
    revalidatePath("/commitments");
    return { ok: true };
  } catch (error) {
    if (error instanceof FormError) return { ok: false, errorCode: error.code };
    return { ok: false, errorCode: reconciliationErrorCode(error) };
  }
}

export async function excludeSettlementLinkInlineAction(input: {
  bankId: number;
  splitwiseId: number;
  excluded: boolean;
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!input || typeof input !== "object") return { ok: false, errorCode: "unexpected" };
  if (!isPositiveId(input.bankId) || !isPositiveId(input.splitwiseId)) {
    return { ok: false, errorCode: "not-found" };
  }
  if (typeof input.excluded !== "boolean") return { ok: false, errorCode: "unexpected" };
  try {
    setSettlementExclusion(input.bankId, input.splitwiseId, input.excluded);
    revalidatePath("/");
    revalidatePath("/plan-vs-actual");
    revalidatePath("/transactions");
    revalidatePath("/commitments");
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: reconciliationErrorCode(error) };
  }
}

export async function undoSettlementLinkInlineAction(input: {
  bankId: number;
  splitwiseId: number;
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!input || typeof input !== "object") return { ok: false, errorCode: "unexpected" };
  if (!isPositiveId(input.bankId) || !isPositiveId(input.splitwiseId)) {
    return { ok: false, errorCode: "not-found" };
  }
  try {
    removeSettlementLink(input.bankId, input.splitwiseId);
    revalidatePath("/");
    revalidatePath("/plan-vs-actual");
    revalidatePath("/transactions");
    revalidatePath("/commitments");
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: reconciliationErrorCode(error) };
  }
}
