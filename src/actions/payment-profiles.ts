"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getCurrentSession } from "../auth/session";
import { FormError, formErrorCode } from "./error-codes";
import { archivePaymentProfile, linkBillPayment, restorePaymentProfile, savePaymentProfile, unlinkBillPayment } from "../db/payment-profiles";
import type { PaymentRule } from "../finance/payment-profiles";
import { currentMonthKey } from "../finance/dates";

function id(value: FormDataEntryValue | null): number {
  const result = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(result) || result <= 0) throw new FormError("invalid-number");
  return result;
}

async function run(form: FormData, write: () => void, failure: "invalid-payment-profile" | "payment-link-conflict"): Promise<never> {
  if (!(await getCurrentSession())) redirect("/login");
  const raw = form.get("month");
  const month = typeof raw === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : currentMonthKey();
  try { write(); revalidatePath("/bills"); }
  catch (error) {
    redirect(`/bills?month=${month}&error=${error instanceof FormError ? formErrorCode(error) : failure}#payment-profiles`);
  }
  redirect(`/bills?month=${month}#payment-profiles`);
}

export async function savePaymentProfileAction(form: FormData) {
  await run(form, () => {
    const name = form.get("name");
    const status = form.get("status");
    if (typeof name !== "string" || !name.trim()) throw new FormError("missing-field");
    if (status !== "confirmed" && status !== "provisional") throw new FormError("invalid-option");
    const rules: PaymentRule[] = [];
    for (let index = 0; index < 8; index++) {
      const value = form.get(`value-${index}`);
      const bank = form.get(`bank-${index}`);
      if (value === null || value === "") {
        if (typeof bank === "string" && bank.trim()) throw new FormError("invalid-payment-profile");
        continue;
      }
      const kind = form.get(`kind-${index}`);
      const currencyCode = form.get(`currency-${index}`);
      if (typeof value !== "string" || typeof bank !== "string" || typeof currencyCode !== "string" || (kind !== "merchant" && kind !== "transfer")) throw new FormError("invalid-option");
      rules.push({ kind, value, bank, currencyCode });
    }
    const rawId = form.get("id");
    savePaymentProfile({ id: rawId ? id(rawId) : undefined, billId: id(form.get("billId")), name, status, rules });
  }, "invalid-payment-profile");
}

export async function archivePaymentProfileAction(form: FormData) {
  await run(form, () => archivePaymentProfile(id(form.get("id"))), "invalid-payment-profile");
}

export async function restorePaymentProfileAction(form: FormData) {
  await run(form, () => restorePaymentProfile(id(form.get("id"))), "invalid-payment-profile");
}

export async function linkBillPaymentAction(form: FormData) {
  await run(form, () => {
    const month = form.get("month");
    if (typeof month !== "string") throw new FormError("invalid-option");
    linkBillPayment({ profileId: id(form.get("profileId")), transactionId: id(form.get("transactionId")), month });
  }, "payment-link-conflict");
}

export async function unlinkBillPaymentAction(form: FormData) {
  await run(form, () => {
    const month = form.get("month");
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FormError("invalid-option");
    unlinkBillPayment(id(form.get("billId")), month);
  }, "payment-link-conflict");
}
