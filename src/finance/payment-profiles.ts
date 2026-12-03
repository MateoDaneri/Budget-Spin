import type { Transaction } from "../db/repository";

export type PaymentRule = { kind: "merchant" | "transfer"; value: string; bank: string; currencyCode: string };
export type PaymentProfile = { id: number; billId: number; name: string; status: "confirmed" | "provisional"; isActive: boolean; rules: PaymentRule[] };
export type BillPaymentLink = { billId: number; month: string; transactionId: number; profileId: number };

/** Exact descriptors and explicit bank aliases; never infer identity from amount or the owner's card. */
export function identityText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en");
}

export function validatePaymentRules(rules: PaymentRule[]): PaymentRule[] {
  if (!Array.isArray(rules) || rules.length < 1 || rules.length > 8) throw new Error("Invalid payment rules.");
  const cleaned = rules.map((rule) => {
    if (!rule || typeof rule.value !== "string" || typeof rule.bank !== "string" || typeof rule.currencyCode !== "string") throw new Error("Invalid payment rule.");
    const value = rule.value.trim();
    const bank = rule.bank.trim();
    if (!/^[A-Z]{3}$/.test(rule.currencyCode)) throw new Error("Invalid currency.");
    if (rule.kind === "transfer") {
      if (!/^\d{3,4}$/.test(value) || !bank || bank.length > 60) throw new Error("Invalid destination.");
    } else if (rule.kind === "merchant") {
      if (value.length < 3 || value.length > 120 || bank) throw new Error("Invalid merchant.");
    } else throw new Error("Invalid rule type.");
    return { kind: rule.kind, value, bank, currencyCode: rule.currencyCode };
  });
  const keys = cleaned.map((r) => `${r.kind}:${identityText(r.value)}:${identityText(r.bank)}:${r.currencyCode}`);
  if (new Set(keys).size !== keys.length) throw new Error("Duplicate rules.");
  return cleaned;
}

export function matchesPaymentProfile(profile: PaymentProfile, txn: Transaction, ownDestinations: ReadonlySet<string>): boolean {
  if (!profile.isActive || txn.status === "discarded" || txn.isRefund || txn.amountMinor <= 0) return false;
  if (txn.kind === "transfer_out" && txn.counterpartyLast4 && ownDestinations.has(txn.counterpartyLast4)) return false;
  return profile.rules.some((rule) => rule.currencyCode === txn.currencyCode && (
    rule.kind === "transfer"
      ? txn.kind === "transfer_out" && txn.counterpartyLast4 === rule.value && identityText(txn.counterpartyBank ?? "") === identityText(rule.bank)
      : txn.kind === "purchase" && !txn.isBillPayment && identityText(txn.description) === identityText(rule.value)
  ));
}
