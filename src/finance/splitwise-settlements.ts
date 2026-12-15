import type { Contact, Transaction } from "@/src/db/repository";
import type { PairRef } from "@/src/finance/actual-spending";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";

export const MAX_SETTLEMENT_DAY_DIFF = 3;

const MAX_MINOR_UNIT = 6;
const INT_MONEY_RE = /^\d{1,15}$/;
const DEC_MONEY_RE = /^\d{1,15}\.\d{1,6}$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type SettlementBank = Pick<
  Transaction,
  "id" | "txnDate" | "description" | "currencyCode" | "amountMinor" | "kind" | "status" | "counterpartyBank" | "counterpartyLast4"
> &
  Partial<Pick<Transaction, "isRefund">>;

export type SettlementShared = Pick<
  SavedSplitwiseExpense,
  "id" | "date" | "description" | "currency" | "paid" | "owed" | "payment" | "deleted"
> & {
  counterpartyId?: number | null;
};

export type SettlementContact = Pick<Contact, "last4" | "name" | "isOwn" | "splitwiseCounterpartyId">;

export type SplitwiseCounterpartyName = {
  counterpartyId: number;
  displayName: string;
};

export type SettlementLinkAmounts = {
  splitwiseMinor: number;
  transferMinor: number;
  deltaMinor: number;
};

export type SettlementMatchKind = "confirmed" | "auto-mapped" | "auto-anonymous";

export type SettlementMatch = {
  bankId: number;
  splitwiseId: number;
  counterpartyId: number | null;
  kind: SettlementMatchKind;
  recipientName: string | null;
  contactMapped: boolean;
  currency: string;
  splitwiseMinor: number;
  transferMinor: number;
  deltaMinor: number;
  bankDate: string;
  splitwiseDate: string;
  counterpartyBank: string | null;
  counterpartyLast4: string | null;
  splitwiseDescription: string;
};

export type MatchSplitwiseSettlementsInput = {
  bank: readonly SettlementBank[];
  shared: readonly SettlementShared[];
  minorUnits: ReadonlyMap<string, number>;
  contacts: readonly SettlementContact[];
  counterparties: readonly SplitwiseCounterpartyName[];
  confirmations: readonly PairRef[];
  exclusions: readonly PairRef[];
  committedTransferIds: ReadonlySet<number>;
};

export type MatchSplitwiseSettlementsResult = {
  matches: SettlementMatch[];
  staleConfirmations: PairRef[];
};

function supportedUnit(unit: number | undefined): unit is number {
  return unit !== undefined && Number.isInteger(unit) && unit >= 0 && unit <= MAX_MINOR_UNIT;
}

/**
 * Converts a non-negative decimal string to integer minor units without floating-point math.
 * Digits beyond `unit` are accepted only when they are zeros; excess precision returns null.
 */
function minor(value: string | null, unit: number | undefined): number | null {
  if (value === null || !supportedUnit(unit) || !(INT_MONEY_RE.test(value) || DEC_MONEY_RE.test(value))) {
    return null;
  }
  const [whole, fraction = ""] = value.split(".");
  if (/[^0]/.test(fraction.slice(unit))) return null;
  const result = Number(whole + fraction.slice(0, unit).padEnd(unit, "0"));
  return Number.isSafeInteger(result) ? result : null;
}

function day(value: string): string {
  return value.slice(0, 10);
}

function dayNumber(value: string): number | null {
  const text = day(value);
  if (!ISO_DAY_RE.test(text)) return null;
  const [year, monthNumber, dayOfMonth] = text.split("-").map(Number);
  const time = Date.UTC(year, monthNumber - 1, dayOfMonth);
  return new Date(time).toISOString().slice(0, 10) === text ? time / 86_400_000 : null;
}

/**
 * Rounding tolerance for matching an outgoing Splitwise settlement to a bank transfer:
 * 5% of the Splitwise paid amount, clamped to [50, 200] in UYU and [2, 10] in other currencies.
 */
export function settlementToleranceMinor(paidMinor: number, currency: string, minorUnit: number): number {
  if (!supportedUnit(minorUnit) || !Number.isSafeInteger(paidMinor) || paidMinor < 0) return 0;
  const scale = 10 ** minorUnit;
  const pct = Math.floor((paidMinor * 5) / 100);
  const floor = (currency === "UYU" ? 50 : 2) * scale;
  const cap = (currency === "UYU" ? 200 : 10) * scale;
  return Math.min(Math.max(pct, floor), cap);
}

function isEligibleBankBase(bank: SettlementBank): boolean {
  return (
    bank.kind === "transfer_out" &&
    !bank.isRefund &&
    bank.status !== "discarded" &&
    Number.isSafeInteger(bank.amountMinor) &&
    bank.amountMinor > 0
  );
}

function parseEligibleSharedPaidMinor(shared: SettlementShared, minorUnits: ReadonlyMap<string, number>): number | null {
  if (!shared.payment || shared.deleted) return null;
  const unit = minorUnits.get(shared.currency);
  if (!supportedUnit(unit)) return null;
  const paidMinor = minor(shared.paid, unit);
  if (paidMinor === null || paidMinor <= 0) return null;
  if (shared.owed !== null) {
    const owedMinor = minor(shared.owed, unit);
    if (owedMinor !== 0) return null;
  }
  return paidMinor;
}

/**
 * Validates whether a single outgoing bank transfer and outgoing Splitwise settlement can be linked:
 * same supported currency, within amount tolerance, and within ±3 UTC days.
 * Commitment-link and own-account checks are enforced separately by the caller/store.
 */
export function confirmableSettlementLink(
  bank: SettlementBank,
  shared: SettlementShared,
  minorUnits: ReadonlyMap<string, number>
): SettlementLinkAmounts | null {
  if (!isEligibleBankBase(bank)) return null;
  const paidMinor = parseEligibleSharedPaidMinor(shared, minorUnits);
  if (paidMinor === null) return null;
  if (bank.currencyCode !== shared.currency) return null;

  const unit = minorUnits.get(shared.currency);
  if (!supportedUnit(unit)) return null;

  const tolerance = settlementToleranceMinor(paidMinor, shared.currency, unit);
  if (Math.abs(bank.amountMinor - paidMinor) > tolerance) return null;

  const bankDay = dayNumber(bank.txnDate);
  const sharedDay = dayNumber(shared.date);
  if (bankDay === null || sharedDay === null || Math.abs(bankDay - sharedDay) > MAX_SETTLEMENT_DAY_DIFF) {
    return null;
  }

  return {
    splitwiseMinor: paidMinor,
    transferMinor: bank.amountMinor,
    deltaMinor: bank.amountMinor - paidMinor
  };
}

/**
 * Matches outgoing Splitwise settlements to outgoing bank transfers in three deterministic passes:
 * 1. Explicit confirmations (highest priority; stale entries are reported and never guessed).
 * 2. Auto-mapped: mutually unique 1:1 matches where the transfer's contact is bound to the counterparty.
 * 3. Auto-anonymous: mutually unique 1:1 matches among remaining transfers (never crossing a different mapped counterparty).
 */
export function matchSplitwiseSettlements(input: MatchSplitwiseSettlementsInput): MatchSplitwiseSettlementsResult {
  const { bank, shared, minorUnits, contacts, counterparties, confirmations, exclusions, committedTransferIds } = input;

  const contactByLast4 = new Map<string, SettlementContact>();
  const ownLast4 = new Set<string>();
  for (const contact of contacts) {
    contactByLast4.set(contact.last4, contact);
    if (contact.isOwn) ownLast4.add(contact.last4);
  }

  const counterpartyNames = new Map<number, string>();
  for (const cp of counterparties) {
    counterpartyNames.set(cp.counterpartyId, cp.displayName);
  }

  const excludedKeys = new Set<string>();
  for (const ex of exclusions) {
    excludedKeys.add(`${ex.bankId}:${ex.splitwiseId}`);
  }
  const isExcluded = (bankId: number, splitwiseId: number) => excludedKeys.has(`${bankId}:${splitwiseId}`);

  const eligibleBank = bank.filter(
    (b) =>
      isEligibleBankBase(b) &&
      !committedTransferIds.has(b.id) &&
      !(b.counterpartyLast4 !== null && ownLast4.has(b.counterpartyLast4))
  );
  const eligibleShared = shared.filter((s) => parseEligibleSharedPaidMinor(s, minorUnits) !== null);

  const eligibleBankById = new Map(eligibleBank.map((b) => [b.id, b]));
  const eligibleSharedById = new Map(eligibleShared.map((s) => [s.id, s]));

  const lockedBank = new Set<number>();
  const lockedShared = new Set<number>();
  const matches: SettlementMatch[] = [];
  const staleConfirmations: PairRef[] = [];

  const buildMatch = (
    b: SettlementBank,
    s: SettlementShared,
    kind: SettlementMatchKind,
    amounts: SettlementLinkAmounts
  ): SettlementMatch => {
    const contact = b.counterpartyLast4 ? (contactByLast4.get(b.counterpartyLast4) ?? null) : null;
    const counterpartyId = s.counterpartyId ?? null;
    const recipientName =
      contact?.name ?? (counterpartyId !== null ? (counterpartyNames.get(counterpartyId) ?? null) : null);
    const contactMapped =
      counterpartyId !== null &&
      contact !== null &&
      !contact.isOwn &&
      contact.splitwiseCounterpartyId === counterpartyId;

    return {
      bankId: b.id,
      splitwiseId: s.id,
      counterpartyId,
      kind,
      recipientName,
      contactMapped,
      currency: b.currencyCode,
      splitwiseMinor: amounts.splitwiseMinor,
      transferMinor: amounts.transferMinor,
      deltaMinor: amounts.deltaMinor,
      bankDate: day(b.txnDate),
      splitwiseDate: day(s.date),
      counterpartyBank: b.counterpartyBank,
      counterpartyLast4: b.counterpartyLast4,
      splitwiseDescription: s.description
    };
  };

  // Pass 1: explicit confirmations
  for (const entry of confirmations) {
    if (isExcluded(entry.bankId, entry.splitwiseId)) continue;
    if (lockedBank.has(entry.bankId) || lockedShared.has(entry.splitwiseId)) continue;
    lockedBank.add(entry.bankId);
    lockedShared.add(entry.splitwiseId);

    const b = eligibleBankById.get(entry.bankId);
    const s = eligibleSharedById.get(entry.splitwiseId);
    const amounts = b && s ? confirmableSettlementLink(b, s, minorUnits) : null;
    if (b && s && amounts !== null) {
      matches.push(buildMatch(b, s, "confirmed", amounts));
    } else {
      staleConfirmations.push(entry);
    }
  }

  // Pass 2: auto-mapped (contact.splitwiseCounterpartyId === s.counterpartyId, mutually unique 1:1)
  const freeBankPass2 = eligibleBank.filter((b) => !lockedBank.has(b.id));
  const freeSharedPass2 = eligibleShared.filter((s) => !lockedShared.has(s.id));

  const isMappedCandidate = (b: SettlementBank, s: SettlementShared): boolean => {
    const counterpartyId = s.counterpartyId ?? null;
    if (counterpartyId === null || b.counterpartyLast4 === null) return false;
    const contact = contactByLast4.get(b.counterpartyLast4);
    if (!contact || contact.isOwn || contact.splitwiseCounterpartyId !== counterpartyId) return false;
    if (isExcluded(b.id, s.id)) return false;
    return confirmableSettlementLink(b, s, minorUnits) !== null;
  };

  for (const b of freeBankPass2) {
    const candidates = freeSharedPass2.filter((s) => isMappedCandidate(b, s));
    if (candidates.length !== 1) continue;
    const s = candidates[0];
    if (freeBankPass2.filter((other) => isMappedCandidate(other, s)).length !== 1) continue;
    const amounts = confirmableSettlementLink(b, s, minorUnits);
    if (amounts === null) continue;
    lockedBank.add(b.id);
    lockedShared.add(s.id);
    matches.push(buildMatch(b, s, "auto-mapped", amounts));
  }

  // Pass 3: auto-anonymous (mutually unique 1:1, excluding transfers mapped to a different counterparty)
  const freeBankPass3 = eligibleBank.filter((b) => !lockedBank.has(b.id));
  const freeSharedPass3 = eligibleShared.filter((s) => !lockedShared.has(s.id));

  const isAnonymousCandidate = (b: SettlementBank, s: SettlementShared): boolean => {
    const counterpartyId = s.counterpartyId ?? null;
    if (b.counterpartyLast4 !== null) {
      const contact = contactByLast4.get(b.counterpartyLast4);
      if (
        contact &&
        contact.splitwiseCounterpartyId !== null &&
        contact.splitwiseCounterpartyId !== counterpartyId
      ) {
        return false;
      }
    }
    if (isExcluded(b.id, s.id)) return false;
    return confirmableSettlementLink(b, s, minorUnits) !== null;
  };

  for (const b of freeBankPass3) {
    const candidates = freeSharedPass3.filter((s) => isAnonymousCandidate(b, s));
    if (candidates.length !== 1) continue;
    const s = candidates[0];
    if (freeBankPass3.filter((other) => isAnonymousCandidate(other, s)).length !== 1) continue;
    const amounts = confirmableSettlementLink(b, s, minorUnits);
    if (amounts === null) continue;
    lockedBank.add(b.id);
    lockedShared.add(s.id);
    matches.push(buildMatch(b, s, "auto-anonymous", amounts));
  }

  matches.sort(
    (a, b) =>
      b.splitwiseDate.localeCompare(a.splitwiseDate) ||
      b.splitwiseId - a.splitwiseId ||
      b.bankId - a.bankId
  );

  return { matches, staleConfirmations };
}
