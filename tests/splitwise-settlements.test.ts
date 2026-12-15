import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/src/auth/session", () => ({ getCurrentSession: vi.fn() }));

import { getCurrentSession } from "@/src/auth/session";
import {
  confirmSettlementLinkInlineAction,
  excludeSettlementLinkInlineAction,
  undoSettlementLinkInlineAction
} from "@/src/actions/reconciliation";
import { closeDb, getDb } from "@/src/db/client";
import { saveCommitment, setCommitmentPaid } from "@/src/db/commitments";
import {
  insertImportedTransaction,
  listCategories,
  listContacts,
  listCurrencies,
  listTransactions,
  migrate,
  saveContactForTransaction
} from "@/src/db/repository";
import { calculateActualMonth } from "@/src/finance/actual-spending";
import {
  confirmableSettlementLink,
  matchSplitwiseSettlements,
  settlementToleranceMinor,
  type SettlementBank,
  type SettlementContact,
  type SettlementShared
} from "@/src/finance/splitwise-settlements";
import { getSplitwiseExpenses } from "@/src/splitwise/client";
import {
  confirmSettlementLink,
  getSplitwiseSyncState,
  listSettlementExclusions,
  listSettlementLinks,
  listSplitwiseCounterparties,
  listSplitwiseImports,
  removeSettlementLink,
  saveSplitwiseSnapshot,
  setSettlementExclusion
} from "@/src/splitwise/store";

const UNITS = new Map([
  ["UYU", 2],
  ["USD", 2]
]);

function makeBank(overrides: Partial<SettlementBank> & { id: number }): SettlementBank {
  return {
    txnDate: "2026-11-10T15:00:00.000Z",
    description: "Transferencia enviada",
    currencyCode: "UYU",
    amountMinor: 127000,
    kind: "transfer_out",
    status: "confirmed",
    isRefund: false,
    counterpartyBank: "Itau",
    counterpartyLast4: "4321",
    ...overrides
  };
}

function makeShared(overrides: Partial<SettlementShared> & { id: number }): SettlementShared {
  return {
    date: "2026-11-10T18:00:00Z",
    description: "Payment",
    currency: "UYU",
    paid: "1273.00",
    owed: "0.00",
    payment: true,
    deleted: false,
    counterpartyId: 77,
    ...overrides
  };
}

describe("settlementToleranceMinor", () => {
  it("applies 5% clamped to [50, 200] in UYU and [2, 10] in USD", () => {
    // UYU floor $50 (5000 minor)
    expect(settlementToleranceMinor(50000, "UYU", 2)).toBe(5000);
    // UYU middle 5%: $1273 -> $63.65 (6365 minor), covers both 1270 (diff 300) and 1300 (diff 2700)
    expect(settlementToleranceMinor(127300, "UYU", 2)).toBe(6365);
    // UYU cap $200 (20000 minor)
    expect(settlementToleranceMinor(1000000, "UYU", 2)).toBe(20000);

    // USD floor $2 (200 minor)
    expect(settlementToleranceMinor(2000, "USD", 2)).toBe(200);
    // USD middle 5%: $100 -> $5 (500 minor)
    expect(settlementToleranceMinor(10000, "USD", 2)).toBe(500);
    // USD cap $10 (1000 minor)
    expect(settlementToleranceMinor(50000, "USD", 2)).toBe(1000);
  });
});

describe("confirmableSettlementLink & matchSplitwiseSettlements (pure engine)", () => {
  it("matches exact and rounded transfers within tolerance and ±3 days, and rejects out-of-bounds", () => {
    const sw = makeShared({ id: 10, paid: "1273.00", date: "2026-11-10T12:00:00Z" });

    // Rounded down: 1270 vs 1273 -> delta -300
    expect(confirmableSettlementLink(makeBank({ id: 1, amountMinor: 127000 }), sw, UNITS)).toEqual({
      splitwiseMinor: 127300,
      transferMinor: 127000,
      deltaMinor: -300
    });

    // Rounded up: 1300 vs 1273 -> delta +2700
    expect(confirmableSettlementLink(makeBank({ id: 1, amountMinor: 130000 }), sw, UNITS)).toEqual({
      splitwiseMinor: 127300,
      transferMinor: 130000,
      deltaMinor: 2700
    });

    // Out of tolerance: 1400 vs 1273 (diff 12700 > 6365)
    expect(confirmableSettlementLink(makeBank({ id: 1, amountMinor: 140000 }), sw, UNITS)).toBeNull();

    // Exact 3-day boundary accepted; 4 days rejected
    expect(
      confirmableSettlementLink(makeBank({ id: 1, txnDate: "2026-11-13T23:59:59Z" }), sw, UNITS)
    ).not.toBeNull();
    expect(
      confirmableSettlementLink(makeBank({ id: 1, txnDate: "2026-11-14T00:00:00Z" }), sw, UNITS)
    ).toBeNull();

    // Cross-currency rejected
    expect(confirmableSettlementLink(makeBank({ id: 1, currencyCode: "USD" }), sw, UNITS)).toBeNull();
  });

  it("enforces 3-pass priority: confirmed > auto-mapped > auto-anonymous", () => {
    const b1 = makeBank({ id: 1, amountMinor: 100000, counterpartyLast4: "1111" });
    const b2 = makeBank({ id: 2, amountMinor: 100000, counterpartyLast4: "2222" });
    const b3 = makeBank({ id: 3, amountMinor: 100000, counterpartyLast4: "3333" });

    const s1 = makeShared({ id: 11, paid: "1000.00", counterpartyId: 101 });
    const s2 = makeShared({ id: 12, paid: "1000.00", counterpartyId: 102 });
    const s3 = makeShared({ id: 13, paid: "1000.00", counterpartyId: 103 });

    const contacts: SettlementContact[] = [
      { last4: "2222", name: "Friend Mapped", isOwn: false, splitwiseCounterpartyId: 102 }
    ];

    const result = matchSplitwiseSettlements({
      bank: [b1, b2, b3],
      shared: [s1, s2, s3],
      minorUnits: UNITS,
      contacts,
      counterparties: [],
      confirmations: [{ bankId: 1, splitwiseId: 11 }],
      exclusions: [],
      committedTransferIds: new Set()
    });

    expect(result.staleConfirmations).toEqual([]);
    const byBank = new Map(result.matches.map((m) => [m.bankId, m]));
    expect(byBank.get(1)?.kind).toBe("confirmed");
    expect(byBank.get(2)?.kind).toBe("auto-mapped");
    expect(byBank.get(2)?.recipientName).toBe("Friend Mapped");
    expect(byBank.get(2)?.contactMapped).toBe(true);
    // After b1/s1 and b2/s2 are locked, b3 and s3 are uniquely left for pass 3
    expect(byBank.get(3)?.kind).toBe("auto-anonymous");
    expect(byBank.get(3)?.recipientName).toBeNull();
    expect(byBank.get(3)?.contactMapped).toBe(false);
  });

  it("requires mutual 1:1 uniqueness and produces zero auto-matches on ambiguity", () => {
    // Two transfers in tolerance for one settlement
    const res1 = matchSplitwiseSettlements({
      bank: [
        makeBank({ id: 1, amountMinor: 127000 }),
        makeBank({ id: 2, amountMinor: 127500 })
      ],
      shared: [makeShared({ id: 10, paid: "1273.00" })],
      minorUnits: UNITS,
      contacts: [],
      counterparties: [],
      confirmations: [],
      exclusions: [],
      committedTransferIds: new Set()
    });
    expect(res1.matches).toEqual([]);

    // Two settlements in tolerance for one transfer
    const res2 = matchSplitwiseSettlements({
      bank: [makeBank({ id: 1, amountMinor: 127000 })],
      shared: [
        makeShared({ id: 10, paid: "1273.00" }),
        makeShared({ id: 11, paid: "1270.00" })
      ],
      minorUnits: UNITS,
      contacts: [],
      counterparties: [],
      confirmations: [],
      exclusions: [],
      committedTransferIds: new Set()
    });
    expect(res2.matches).toEqual([]);
  });

  it("enforces security and domain guards (isOwn, committed, discarded, refund, incoming, deleted, wrong counterparty)", () => {
    const sw = makeShared({ id: 10, paid: "1000.00", counterpartyId: 200 });
    const base = {
      minorUnits: UNITS,
      counterparties: [],
      confirmations: [],
      exclusions: []
    };

    // isOwn contact excluded
    expect(
      matchSplitwiseSettlements({
        ...base,
        bank: [makeBank({ id: 1, amountMinor: 100000, counterpartyLast4: "9999" })],
        shared: [sw],
        contacts: [{ last4: "9999", name: "My Savings", isOwn: true, splitwiseCounterpartyId: null }],
        committedTransferIds: new Set()
      }).matches
    ).toEqual([]);

    // Commitment-linked transfer excluded
    expect(
      matchSplitwiseSettlements({
        ...base,
        bank: [makeBank({ id: 1, amountMinor: 100000 })],
        shared: [sw],
        contacts: [],
        committedTransferIds: new Set([1])
      }).matches
    ).toEqual([]);

    // Discarded, refund, incoming transfer excluded
    expect(
      matchSplitwiseSettlements({
        ...base,
        bank: [
          makeBank({ id: 1, amountMinor: 100000, status: "discarded" }),
          makeBank({ id: 2, amountMinor: 100000, isRefund: true }),
          makeBank({ id: 3, amountMinor: 100000, kind: "transfer_in" }),
          makeBank({ id: 4, amountMinor: 100000, kind: "purchase" })
        ],
        shared: [sw],
        contacts: [],
        committedTransferIds: new Set()
      }).matches
    ).toEqual([]);

    // Incoming Splitwise payment (paid=0, owed>0) and deleted Splitwise payment excluded
    expect(
      matchSplitwiseSettlements({
        ...base,
        bank: [makeBank({ id: 1, amountMinor: 100000 })],
        shared: [
          makeShared({ id: 11, paid: "0.00", owed: "1000.00" }),
          makeShared({ id: 12, paid: "1000.00", owed: "0.00", deleted: true }),
          makeShared({ id: 13, paid: "1000.00", owed: "0.00", payment: false })
        ],
        contacts: [],
        committedTransferIds: new Set()
      }).matches
    ).toEqual([]);

    // Transfer mapped to Friend A (100) must NEVER auto-match Friend B (200)
    expect(
      matchSplitwiseSettlements({
        ...base,
        bank: [makeBank({ id: 1, amountMinor: 100000, counterpartyLast4: "4321" })],
        shared: [makeShared({ id: 10, paid: "1000.00", counterpartyId: 200 })],
        contacts: [{ last4: "4321", name: "Friend A", isOwn: false, splitwiseCounterpartyId: 100 }],
        committedTransferIds: new Set()
      }).matches
    ).toEqual([]);
  });

  it("auto-matches multiple bank accounts (last4) mapped to the same Splitwise counterparty", () => {
    const contacts: SettlementContact[] = [
      { last4: "1111", name: "Alex", isOwn: false, splitwiseCounterpartyId: 50 },
      { last4: "2222", name: "Alex", isOwn: false, splitwiseCounterpartyId: 50 }
    ];
    const result = matchSplitwiseSettlements({
      bank: [
        makeBank({ id: 1, txnDate: "2026-11-01T10:00:00Z", amountMinor: 100000, counterpartyLast4: "1111" }),
        makeBank({ id: 2, txnDate: "2026-11-15T10:00:00Z", amountMinor: 200000, counterpartyLast4: "2222" })
      ],
      shared: [
        makeShared({ id: 10, date: "2026-11-01T12:00:00Z", paid: "1000.00", counterpartyId: 50 }),
        makeShared({ id: 20, date: "2026-11-15T12:00:00Z", paid: "2000.00", counterpartyId: 50 })
      ],
      minorUnits: UNITS,
      contacts,
      counterparties: [],
      confirmations: [],
      exclusions: [],
      committedTransferIds: new Set()
    });

    expect(result.matches).toHaveLength(2);
    expect(result.matches.every((m) => m.kind === "auto-mapped" && m.contactMapped && m.recipientName === "Alex")).toBe(true);
  });

  it("reports staleConfirmations when a confirmed settlement is deleted or edited out of tolerance", () => {
    const b1 = makeBank({ id: 1, amountMinor: 100000 });
    const b2 = makeBank({ id: 2, amountMinor: 100000 });

    const result = matchSplitwiseSettlements({
      bank: [b1, b2],
      shared: [
        makeShared({ id: 10, paid: "1000.00", deleted: true }),
        makeShared({ id: 20, paid: "5000.00", deleted: false })
      ],
      minorUnits: UNITS,
      contacts: [],
      counterparties: [],
      confirmations: [
        { bankId: 1, splitwiseId: 10 },
        { bankId: 2, splitwiseId: 20 }
      ],
      exclusions: [],
      committedTransferIds: new Set()
    });

    expect(result.matches).toEqual([]);
    expect(result.staleConfirmations).toEqual([
      { bankId: 1, splitwiseId: 10 },
      { bankId: 2, splitwiseId: 20 }
    ]);
  });
});

describe("Splitwise client counterpartyId extraction", () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
  const mockFetch = (...responses: Response[]): typeof fetch =>
    vi.fn().mockImplementation(async () => responses.shift()) as unknown as typeof fetch;

  it("extracts counterpartyId only on active outgoing single-recipient payments and never stores names", async () => {
    const expenses = [
      // Outgoing payment to user 99 -> extracts 99
      {
        id: 1,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        cost: "1273.00",
        currency_code: "UYU",
        payment: true,
        deleted_at: null,
        users: [
          { user_id: 5, paid_share: "1273.00", owed_share: "0.0", user: { first_name: "Me" } },
          { user_id: 99, paid_share: "0.0", owed_share: "1273.00", user: { first_name: "SecretName", email: "a@b.test" } }
        ]
      },
      // Non-payment expense -> null
      {
        id: 2,
        date: "2026-11-10T12:00:00Z",
        description: "Dinner",
        cost: "100.00",
        currency_code: "UYU",
        payment: false,
        deleted_at: null,
        users: [
          { user_id: 5, paid_share: "100.00", owed_share: "50.00" },
          { user_id: 99, paid_share: "0.00", owed_share: "50.00" }
        ]
      },
      // Incoming payment (user did not pay) -> null
      {
        id: 3,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        cost: "500.00",
        currency_code: "UYU",
        payment: true,
        deleted_at: null,
        users: [
          { user_id: 5, paid_share: "0.00", owed_share: "500.00" },
          { user_id: 99, paid_share: "500.00", owed_share: "0.00" }
        ]
      },
      // Deleted outgoing payment -> null
      {
        id: 4,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        cost: "500.00",
        currency_code: "UYU",
        payment: true,
        deleted_at: "2026-11-11T00:00:00Z",
        users: [
          { user_id: 5, paid_share: "500.00", owed_share: "0.00" },
          { user_id: 99, paid_share: "0.00", owed_share: "500.00" }
        ]
      },
      // Ambiguous multi-recipient payment -> null
      {
        id: 5,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        cost: "500.00",
        currency_code: "UYU",
        payment: true,
        deleted_at: null,
        users: [
          { user_id: 5, paid_share: "500.00", owed_share: "0.00" },
          { user_id: 99, paid_share: "0.00", owed_share: "250.00" },
          { user_id: 100, paid_share: "0.00", owed_share: "250.00" }
        ]
      }
    ];

    const parsed = await getSplitwiseExpenses("secret", mockFetch(json({ user: { id: 5 } }), json({ expenses })));
    expect(parsed.map((e) => ({ id: e.id, counterpartyId: e.counterpartyId }))).toEqual([
      { id: 1, counterpartyId: 99 },
      { id: 2, counterpartyId: null },
      { id: 3, counterpartyId: null },
      { id: 4, counterpartyId: null },
      { id: 5, counterpartyId: null }
    ]);
    expect(JSON.stringify(parsed)).not.toContain("SecretName");
    expect(JSON.stringify(parsed)).not.toContain("a@b.test");
  });
});

describe("settlement links store, migration 0011, server actions, and accounting invariance", () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `settlements-${crypto.randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = dbPath;
    closeDb();
    vi.mocked(getCurrentSession).mockResolvedValue({ userId: "test-user", username: "tester" });
  });

  afterEach(() => {
    vi.clearAllMocks();
    closeDb();
    for (const suffix of ["", "-shm", "-wal"]) fs.rmSync(dbPath + suffix, { force: true });
    delete process.env.DATABASE_PATH;
  });

  function insertTransfer(opts: { date: string; amountMinor: number; last4: string; messageId: string; currency?: string }): number {
    insertImportedTransaction({
      txnDate: opts.date,
      description: "Transferencia a terceros",
      currencyCode: opts.currency ?? "UYU",
      amountMinor: opts.amountMinor,
      kind: "transfer_out",
      counterpartyBank: "Itau",
      counterpartyLast4: opts.last4,
      source: "itau_email",
      messageId: opts.messageId
    });
    return listTransactions().find((t) => t.messageId === opts.messageId)!.id;
  }

  it("names an anonymous recipient once, binds the contact, and auto-matches future settlements as auto-mapped", () => {
    saveSplitwiseSnapshot(42, [
      {
        id: 101,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "1273.00",
        paid: "1273.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 88
      },
      {
        id: 102,
        date: "2026-11-20T12:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "850.00",
        paid: "850.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 88
      }
    ]);

    const t1 = insertTransfer({ date: "2026-11-10T14:00:00Z", amountMinor: 127000, last4: "4321", messageId: "<s1@test>" });
    const t2 = insertTransfer({ date: "2026-11-20T14:00:00Z", amountMinor: 85000, last4: "4321", messageId: "<s2@test>" });

    const units = new Map(listCurrencies().map((c) => [c.code, c.minorUnit]));

    // Before naming: both auto-match anonymously
    const before = matchSplitwiseSettlements({
      bank: listTransactions(),
      shared: listSplitwiseImports().expenses,
      minorUnits: units,
      contacts: listContacts(),
      counterparties: listSplitwiseCounterparties(),
      confirmations: listSettlementLinks(),
      exclusions: listSettlementExclusions(),
      committedTransferIds: new Set()
    });
    expect(before.matches).toHaveLength(2);
    expect(before.matches.every((m) => m.kind === "auto-anonymous" && m.recipientName === null)).toBe(true);

    // Confirm and name first settlement
    confirmSettlementLink(t1, 101, "  Sofía  ");

    expect(listSettlementLinks()).toEqual([{ bankId: t1, splitwiseId: 101 }]);
    expect(listSplitwiseCounterparties()).toEqual([{ counterpartyId: 88, displayName: "Sofía" }]);
    expect(listContacts()).toEqual([
      expect.objectContaining({ last4: "4321", name: "Sofía", isOwn: false, splitwiseCounterpartyId: 88 })
    ]);

    // After naming: first is confirmed, second automatically becomes auto-mapped with recipientName "Sofía"
    const after = matchSplitwiseSettlements({
      bank: listTransactions(),
      shared: listSplitwiseImports().expenses,
      minorUnits: units,
      contacts: listContacts(),
      counterparties: listSplitwiseCounterparties(),
      confirmations: listSettlementLinks(),
      exclusions: listSettlementExclusions(),
      committedTransferIds: new Set()
    });
    const m1 = after.matches.find((m) => m.bankId === t1)!;
    const m2 = after.matches.find((m) => m.bankId === t2)!;
    expect(m1.kind).toBe("confirmed");
    expect(m1.recipientName).toBe("Sofía");
    expect(m1.contactMapped).toBe(true);
    expect(m2.kind).toBe("auto-mapped");
    expect(m2.recipientName).toBe("Sofía");
    expect(m2.contactMapped).toBe(true);

    // Accounting invariance: calculateActualMonth() totals are 0 (settlements & linked settlement transfers stay out)
    const actual = calculateActualMonth("2026-11", listTransactions(), listSplitwiseImports().expenses, units);
    expect(actual.totals).toEqual([]);
    expect(actual.contributions).toEqual([]);
  });

  it("blocks auto-matching when excluded and restores when un-excluded, and clears counterparty binding when marked isOwn", () => {
    saveSplitwiseSnapshot(42, [
      {
        id: 201,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "1000.00",
        paid: "1000.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 91
      }
    ]);
    const t1 = insertTransfer({ date: "2026-11-10T15:00:00Z", amountMinor: 100000, last4: "5555", messageId: "<ex1@test>" });
    const units = new Map(listCurrencies().map((c) => [c.code, c.minorUnit]));

    // Confirm first, then exclude -> exclusion removes confirmation and blocks auto-match
    confirmSettlementLink(t1, 201, "Diego");
    setSettlementExclusion(t1, 201, true);
    expect(listSettlementLinks()).toEqual([]);
    expect(listSettlementExclusions()).toEqual([{ bankId: t1, splitwiseId: 201 }]);

    const blocked = matchSplitwiseSettlements({
      bank: listTransactions(),
      shared: listSplitwiseImports().expenses,
      minorUnits: units,
      contacts: listContacts(),
      counterparties: listSplitwiseCounterparties(),
      confirmations: listSettlementLinks(),
      exclusions: listSettlementExclusions(),
      committedTransferIds: new Set()
    });
    expect(blocked.matches).toEqual([]);

    // Un-exclude restores auto-match
    setSettlementExclusion(t1, 201, false);
    const restored = matchSplitwiseSettlements({
      bank: listTransactions(),
      shared: listSplitwiseImports().expenses,
      minorUnits: units,
      contacts: listContacts(),
      counterparties: listSplitwiseCounterparties(),
      confirmations: listSettlementLinks(),
      exclusions: listSettlementExclusions(),
      committedTransferIds: new Set()
    });
    expect(restored.matches).toHaveLength(1);
    expect(restored.matches[0].kind).toBe("auto-mapped");

    // Marking the contact as own clears splitwise_counterparty_id and prevents linking
    saveContactForTransaction(t1, "Mi cuenta", true);
    expect(listContacts().find((c) => c.last4 === "5555")).toMatchObject({
      isOwn: true,
      splitwiseCounterpartyId: null
    });
    expect(() => confirmSettlementLink(t1, 201)).toThrow("pair-changed");
  });

  it("refuses commitment-linked transfers, already-paired sides, and invalid names, and validates inline actions", async () => {
    migrate();
    saveSplitwiseSnapshot(42, [
      {
        id: 301,
        date: "2026-11-10T12:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "1000.00",
        paid: "1000.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 70
      },
      {
        id: 302,
        date: "2026-11-10T13:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "1000.00",
        paid: "1000.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 71
      }
    ]);
    const t1 = insertTransfer({ date: "2026-11-10T14:00:00Z", amountMinor: 100000, last4: "6666", messageId: "<c1@test>" });
    const t2 = insertTransfer({ date: "2026-11-10T15:00:00Z", amountMinor: 100000, last4: "7777", messageId: "<c2@test>" });

    // Unauthorized rejected
    vi.mocked(getCurrentSession).mockResolvedValueOnce(null);
    expect(await confirmSettlementLinkInlineAction({ bankId: t1, splitwiseId: 301, recipientName: "Ana" })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });

    // Over-long name rejected
    expect(
      await confirmSettlementLinkInlineAction({ bankId: t1, splitwiseId: 301, recipientName: "x".repeat(81) })
    ).toEqual({ ok: false, errorCode: "invalid-contact" });

    // Confirm t1 <-> 301 succeeds
    expect(await confirmSettlementLinkInlineAction({ bankId: t1, splitwiseId: 301, recipientName: "Ana" })).toEqual({
      ok: true
    });

    // Already-paired rejected on both sides
    expect(await confirmSettlementLinkInlineAction({ bankId: t1, splitwiseId: 302 })).toEqual({
      ok: false,
      errorCode: "already-paired"
    });
    expect(await confirmSettlementLinkInlineAction({ bankId: t2, splitwiseId: 301 })).toEqual({
      ok: false,
      errorCode: "already-paired"
    });

    // Undo and re-exclude via inline actions
    expect(await undoSettlementLinkInlineAction({ bankId: t1, splitwiseId: 301 })).toEqual({ ok: true });
    expect(() => removeSettlementLink(t1, 301)).toThrow("not-found");
    expect(await excludeSettlementLinkInlineAction({ bankId: t1, splitwiseId: 301, excluded: true })).toEqual({
      ok: true
    });
    expect(await excludeSettlementLinkInlineAction({ bankId: t1, splitwiseId: 301, excluded: false })).toEqual({
      ok: true
    });

    // Commitment-linked transfer cannot be linked as a settlement
    const cat = listCategories("expense", true)[0]!;
    const commitmentId = saveCommitment({
      name: "Rent",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 100000,
      fxRateToBase: null,
      frequency: "monthly",
      startDate: "2026-01-01"
    });
    setCommitmentPaid(commitmentId, "2026-11", true);
    getDb()
      .prepare(
        "INSERT INTO commitment_payment_links (commitment_id, month, transaction_id, link_source, rule_id, linked_at) VALUES (?, ?, ?, 'receipt', NULL, ?)"
      )
      .run(commitmentId, "2026-11", t2, "2026-11-10T16:00:00.000Z");
    expect(await confirmSettlementLinkInlineAction({ bankId: t2, splitwiseId: 302 })).toEqual({
      ok: false,
      errorCode: "pair-changed"
    });
  });

  it("resets splitwise_sync_account.full_synced_at to NULL when migration 0011 runs", () => {
    saveSplitwiseSnapshot(
      42,
      [],
      { mode: "full", startedAt: "2026-11-01T00:00:00.000Z", watermark: "2026-11-01T00:00:00.000Z" }
    );
    expect(getSplitwiseSyncState()?.fullSyncedAt).toBe("2026-11-01T00:00:00.000Z");

    const db = getDb();
    db.prepare("DELETE FROM schema_migrations WHERE name = '0011_splitwise_settlement_links'").run();
    migrate();

    expect(getSplitwiseSyncState()?.fullSyncedAt).toBeNull();
  });
});
