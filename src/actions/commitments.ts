"use server";

import { revalidatePath } from "next/cache";
import { FormError, formErrorCode, type ActionResult } from "@/src/actions/error-codes";
import { getCurrentSession } from "@/src/auth/session";
import {
  archiveCommitment,
  archiveCommitmentRuleSet,
  createCommitmentFromTransaction,
  getCommitment,
  linkCommitmentPayment,
  restoreCommitment,
  restoreCommitmentRuleSet,
  saveCommitment,
  saveCommitmentRuleSet,
  setCommitmentPaid,
  unlinkCommitmentPayment,
  updateCommitmentExpectedAmount
} from "@/src/db/commitments";
import {
  listCurrencies,
  type CustomRecurrenceAnchor,
  type CustomRecurrenceUnit,
  type Frequency
} from "@/src/db/repository";
import type {
  BudgetRole,
  CommitmentRule,
  CommitmentRuleStatus,
  PaymentMode
} from "@/src/finance/commitments";
import { parseMoneyToMinor } from "@/src/finance/money";

function revalidateWorkspace() {
  revalidatePath("/");
  revalidatePath("/plan-vs-actual");
  revalidatePath("/commitments");
  revalidatePath("/transactions");
  revalidatePath("/plans");
  revalidatePath("/settings");
}

function parseAmountRawToMinor(raw: string, currencyCode: string): number {
  const currency = listCurrencies().find((c) => c.code === currencyCode.toUpperCase());
  if (!currency) {
    throw new FormError("unknown-currency", currencyCode);
  }
  try {
    return parseMoneyToMinor(raw, currency.minorUnit);
  } catch {
    throw new FormError("invalid-amount");
  }
}

export type SaveCommitmentActionInput = {
  id?: number;
  name: string;
  paymentMode: PaymentMode;
  budgetRole: BudgetRole;
  categoryId: number;
  currencyCode: string | null;
  amountMinor?: number | null;
  amountRaw?: string | null;
  fxRateToBase?: number | null;
  frequency?: Frequency;
  customInterval?: number | null;
  customUnit?: CustomRecurrenceUnit | null;
  customAnchor?: CustomRecurrenceAnchor | null;
  customDayOfMonth?: number | null;
  customDayOfWeek?: number | null;
  dueDay?: number | null;
  startDate?: string;
  endDate?: string | null;
  isCardPayment?: boolean;
};

export async function saveCommitmentAction(
  input: SaveCommitmentActionInput
): Promise<ActionResult<{ id: number }>> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };

  try {
    const currencyCode = input.currencyCode ? input.currencyCode.trim().toUpperCase() : null;
    let amountMinor: number | null = input.amountMinor ?? null;
    if (input.amountRaw !== undefined) {
      const trimmed = (input.amountRaw ?? "").trim();
      if (trimmed === "") {
        amountMinor = null;
      } else {
        if (!currencyCode) throw new FormError("missing-field", "Currency");
        amountMinor = parseAmountRawToMinor(trimmed, currencyCode);
      }
    }

    const id = saveCommitment({
      id: input.id,
      name: input.name,
      paymentMode: input.paymentMode,
      budgetRole: input.budgetRole,
      categoryId: input.categoryId,
      currencyCode,
      amountMinor,
      fxRateToBase: input.fxRateToBase ?? null,
      frequency: input.frequency,
      customInterval: input.customInterval ?? null,
      customUnit: input.customUnit ?? null,
      customAnchor: input.customAnchor ?? null,
      customDayOfMonth: input.customDayOfMonth ?? null,
      customDayOfWeek: input.customDayOfWeek ?? null,
      dueDay: input.dueDay ?? null,
      startDate: input.startDate,
      endDate: input.endDate ?? null,
      isCardPayment: Boolean(input.isCardPayment)
    });
    revalidateWorkspace();
    return { ok: true, data: { id } };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function archiveCommitmentAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };

  try {
    archiveCommitment(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function restoreCommitmentAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };

  try {
    restoreCommitment(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function setCommitmentPaidAction(input: {
  commitmentId: number;
  month: string;
  paid: boolean;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(input.commitmentId) || input.commitmentId <= 0) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    setCommitmentPaid(input.commitmentId, input.month, input.paid);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function linkCommitmentPaymentAction(input: {
  commitmentId: number;
  ruleId: number;
  transactionId: number;
  month: string;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (
    !Number.isSafeInteger(input.commitmentId) ||
    input.commitmentId <= 0 ||
    !Number.isSafeInteger(input.ruleId) ||
    input.ruleId <= 0 ||
    !Number.isSafeInteger(input.transactionId) ||
    input.transactionId <= 0
  ) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    linkCommitmentPayment(input);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function unlinkCommitmentPaymentAction(input: {
  commitmentId: number;
  month: string;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(input.commitmentId) || input.commitmentId <= 0) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    unlinkCommitmentPayment(input.commitmentId, input.month);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function saveCommitmentRuleAction(input: {
  id?: number;
  commitmentId: number;
  name: string;
  status: CommitmentRuleStatus;
  rules: CommitmentRule[];
}): Promise<ActionResult<{ id: number }>> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(input.commitmentId) || input.commitmentId <= 0) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    const id = saveCommitmentRuleSet(input);
    revalidateWorkspace();
    return { ok: true, data: { id } };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function archiveCommitmentRuleAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };

  try {
    archiveCommitmentRuleSet(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function restoreCommitmentRuleAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };

  try {
    restoreCommitmentRuleSet(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function updateCommitmentAmountAction(input: {
  commitmentId: number;
  amountMinor?: number;
  amountRaw?: string;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(input.commitmentId) || input.commitmentId <= 0) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    let amountMinor: number;
    if (input.amountMinor !== undefined) {
      amountMinor = input.amountMinor;
    } else if (input.amountRaw !== undefined) {
      const existing = getCommitment(input.commitmentId);
      if (!existing) throw new FormError("commitment-not-found");
      if (!existing.currencyCode) throw new FormError("missing-field", "Currency");
      amountMinor = parseAmountRawToMinor(input.amountRaw.trim(), existing.currencyCode);
    } else {
      throw new FormError("missing-field", "Amount");
    }

    updateCommitmentExpectedAmount(input.commitmentId, amountMinor);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function createCommitmentFromTransactionAction(input: {
  transactionId: number;
  name: string;
  paymentMode: PaymentMode;
  budgetRole: BudgetRole;
  categoryId: number;
  dueDay?: number | null;
  fxRateToBase?: number | null;
}): Promise<ActionResult<{ id: number }>> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (
    !Number.isSafeInteger(input.transactionId) ||
    input.transactionId <= 0 ||
    !Number.isSafeInteger(input.categoryId) ||
    input.categoryId <= 0
  ) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    const id = createCommitmentFromTransaction(input);
    revalidateWorkspace();
    return { ok: true, data: { id } };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function includeCommitmentInPlanAction(commitmentId: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(commitmentId) || commitmentId <= 0) {
    return { ok: false, errorCode: "invalid-number" };
  }

  try {
    const existing = getCommitment(commitmentId);
    if (!existing || !existing.isActive) throw new FormError("commitment-not-found");
    if (existing.budgetRole !== "not_budgeted") return { ok: true };

    saveCommitment({
      id: existing.id,
      name: existing.name,
      paymentMode: existing.paymentMode,
      budgetRole: "committed",
      categoryId: existing.categoryId,
      currencyCode: existing.currencyCode,
      amountMinor: existing.amountMinor,
      fxRateToBase: existing.fxRateToBase,
      frequency: existing.frequency,
      customInterval: existing.customInterval,
      customUnit: existing.customUnit,
      customAnchor: existing.customAnchor,
      customDayOfMonth: existing.customDayOfMonth,
      customDayOfWeek: existing.customDayOfWeek,
      dueDay: existing.dueDay,
      startDate: existing.startDate,
      endDate: existing.endDate,
      isCardPayment: existing.isCardPayment
    });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}
