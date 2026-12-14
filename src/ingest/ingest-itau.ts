import { getIngestCursor, insertCardPayment, insertImportedTransaction, listCurrencies, recordIngestRun, saveIngestCursor } from "@/src/db/repository";
import { isGeminiAutoCategorizeEnabled, isGeminiConfigured } from "@/src/categorize/gemini";
import { categorizeUncategorizedItauMerchants } from "@/src/categorize/run-categorize";
import { parseMoneyToMinor } from "@/src/finance/money";
import { fetchQuarantinedMail, fetchRecentMail, mailboxCursorKey, readImapConfigFromEnv, type ImapConfig, type IngestCursor, type MailBatch } from "./imap";
import { isItauAviso, parseItauAviso, UnrecognizedNoticeError, type ItauEmailInput } from "./itau-parser";
import { isItauTransfer, parseItauTransfer } from "./itau-transfer";
import { isItauBillPayment, isItauCardPayment, parseItauBillPayment } from "./itau-payments";
import { ImapQuarantine } from "./imap-quarantine";
import { runStatementIngest } from './ingest-statement';
import { readSenderAuthMode, readTrustedAuthservId, senderAuthVerdict, type SenderAuthMode } from "./sender-auth";

export type IngestSummary = { messagesSeen: number; inserted: number; skipped: number };

const SOURCE = "itau_email";

/**
 * Runs one ingest pass: fetch recent mail, keep the Itaú avisos, convert and
 * insert them (deduped by Message-ID), and record the run. The mail fetcher is
 * injectable so the orchestration can be tested without a live IMAP server.
 * Every outcome — including failure — is written to ingest_runs so a watchdog
 * can detect a silently broken parser (no inserts over N days).
 */
export async function runItauIngest(options?: {
  fetcher?: (config: ImapConfig, cursor: IngestCursor | null) => Promise<MailBatch>;
  retryFetcher?: typeof fetchQuarantinedMail;
}): Promise<IngestSummary> {
  const config = readImapConfigFromEnv();
  if (!config) {
    throw new Error("IMAP is not configured. Set ITAU_IMAP_HOST, ITAU_IMAP_USER and ITAU_IMAP_PASSWORD.");
  }

  const startedAt = new Date().toISOString();
  const fetcher = options?.fetcher ?? fetchRecentMail;

  const cursorKey = mailboxCursorKey(config);
  let messagesSeen = 0;
  let inserted = 0;
  let skipped = 0;
  try {
    // Read before any mail is fetched: an invalid value stops the run (fail
    // closed) instead of importing in a weaker mode than the operator asked for,
    // and the failure is recorded in ingest_runs like any other failed pass.
    const senderAuthMode = readSenderAuthMode();
    const minorUnits = new Map(listCurrencies().map((currency) => [currency.code, currency.minorUnit]));
    const senderAuth: SenderAuthOptions = { mode: senderAuthMode, trustedAuthservId: readTrustedAuthservId() };
    const quarantine = await ImapQuarantine.open(cursorKey);
    const previous = getIngestCursor(cursorKey);
    if (previous) {
      const retry = quarantine.retry(previous.uidValidity);
      if (retry.length) {
        const messages = await (options?.retryFetcher ?? fetchQuarantinedMail)(config, previous.uidValidity, retry);
        const completed: number[] = [];
        for (const message of messages) {
          if (message.uid === undefined || !retry.includes(message.uid)) throw new Error("Unexpected retained IMAP notice.");
          try {
            messagesSeen++;
            if (processMessage(message, minorUnits, senderAuth)) inserted++; else skipped++;
            completed.push(message.uid);
          } catch (error) { if (!(error instanceof UnrecognizedNoticeError)) throw error; skipped++; }
        }
        await quarantine.finishRetry(previous.uidValidity, retry, completed);
      }
    }
    // Bounded catch-up: at most 5,000 UID positions per trigger, with each batch
    // committed separately so a later failure never loses an earlier checkpoint.
    for (let window = 0; window < 10; window++) {
      const previous = getIngestCursor(cursorKey);
      const batch = await fetcher(config, previous);
      // Candidates the fetcher could not download safely (oversized/incomplete).
      for (const rejected of batch.rejected ?? []) {
        messagesSeen += 1;
        await quarantine.add(batch.cursor.uidValidity, rejected.uid, rejected.reason);
        skipped += 1;
      }
      for (const message of batch.messages) {
        messagesSeen += 1;
        try {
          const result = processMessage(message, minorUnits, senderAuth);
          if (result) inserted += 1;
          else skipped += 1;
        } catch (error) {
          if (!(error instanceof UnrecognizedNoticeError) || message.uid === undefined) throw error;
          // Persist the locator and reason code before advancing the cursor; no mail bodies are saved.
          await quarantine.add(batch.cursor.uidValidity, message.uid, error.reason);
          skipped += 1;
        }
      }
      if (batch.hasMore && previous?.uidValidity === batch.cursor.uidValidity && batch.cursor.lastUid <= previous.lastUid) {
        throw new Error("IMAP cursor did not advance.");
      }
      saveIngestCursor(cursorKey, batch.cursor.uidValidity, batch.cursor.lastUid);
      if (!batch.hasMore) break;
    }
    recordIngestRun({ source: SOURCE, startedAt, messagesSeen, inserted, skipped, status: quarantine.count() ? "error" : "ok", ...(quarantine.count() ? { error: "Unrecognized notices retained for review." } : {}) });
    // Statement history has its own cursor and quarantine; a failure does not rewind purchases.
    if (!options?.fetcher) { try { await runStatementIngest(config); } catch { /* Recorded separately. */ } }
    // Opt-in Gemini categorization on verified (sender_auth='pass') new Itaú purchases; non-fatal.
    if (!options?.fetcher && inserted > 0 && isGeminiAutoCategorizeEnabled() && isGeminiConfigured()) {
      try {
        await categorizeUncategorizedItauMerchants();
      } catch {
        /* Never break IMAP ingest or rewind checkpoints if Gemini is unreachable. */
      }
    }
    return { messagesSeen, inserted, skipped };
  } catch (error) {
    // Provider exceptions can contain server-supplied text; never persist it.
    recordIngestRun({ source: SOURCE, startedAt, messagesSeen, inserted, skipped, status: "error", error: "IMAP synchronization failed." });
    throw error;
  }
}

type SenderAuthOptions = { mode: SenderAuthMode; trustedAuthservId: string | null };

function processMessage(message: ItauEmailInput, minorUnits: Map<string, number>, senderAuthOptions: SenderAuthOptions): boolean {
  const candidateLabel = message.uid === undefined ? "Candidate notification" : `Candidate notification UID ${message.uid}`;
  const cardPayment = isItauCardPayment(message);
  // Same classification as before enforcement existed; card payments are checked first.
  const transfer = !cardPayment && isItauTransfer(message);
  const billPayment = !cardPayment && isItauBillPayment(message);
  if (!cardPayment && !transfer && !billPayment && !isItauAviso(message)) return false;
  const senderAuth = senderAuthVerdict(message.authenticationResults, message.from, senderAuthOptions.trustedAuthservId);
  // Enforcement mode (MEJ-002, opt-in): a candidate that does not pass sender
  // authentication is retained before parsing or inserting, so a spoofed notice
  // never reaches observed spending or card payments. Observation mode only
  // records the verdict below.
  if (senderAuthOptions.mode === "enforce" && senderAuth !== "pass") {
    throw new UnrecognizedNoticeError(`${candidateLabel} failed sender authentication.`, "unauthenticated");
  }
  if (cardPayment) {
    if (!message.messageId || !Number.isFinite(message.date.getTime())) throw new UnrecognizedNoticeError(`${candidateLabel} has no Message-ID or date.`);
    return insertCardPayment(message.messageId, message.date.toISOString()).inserted;
  }
  const aviso = transfer ? parseItauTransfer(message) : billPayment ? parseItauBillPayment(message) : parseItauAviso(message);
  if (!aviso || !aviso.messageId) throw new UnrecognizedNoticeError(`${candidateLabel} could not be parsed or has no Message-ID.`);
  const minorUnit = minorUnits.get(aviso.currencyCode);
  // Every failure below is a property of this one message: it is retained with a
  // fixed reason code so the pass and its checkpoint can continue.
  if (minorUnit === undefined) throw new UnrecognizedNoticeError(`${candidateLabel} has an unconfigured currency.`, "unconfigured_currency");
  if ((aviso.amountRaw.split(".")[1] ?? "").length > minorUnit) throw new UnrecognizedNoticeError(`${candidateLabel} has unsupported amount precision.`, "unsupported_precision");
  let amountMinor: number;
  try {
    amountMinor = parseMoneyToMinor(aviso.amountRaw, minorUnit);
    if (!Number.isSafeInteger(amountMinor)) throw new Error();
  } catch { throw new UnrecognizedNoticeError(`${candidateLabel} has an invalid amount.`, "invalid_amount"); }
  if (amountMinor <= 0) throw new UnrecognizedNoticeError(`${candidateLabel} has a non-positive amount and requires review.`, "non_positive_amount");
  return insertImportedTransaction({
    txnDate: aviso.txnDateIso, description: aviso.merchant, currencyCode: aviso.currencyCode,
    amountMinor, cardNetwork: aviso.cardNetwork, cardLast4: aviso.cardLast4, paymentMethod: aviso.paymentMethod, isRefund: aviso.isRefund ?? false, isBillPayment: billPayment, counterpartyBank: aviso.counterpartyBank ?? null, counterpartyLast4: aviso.counterpartyLast4 ?? null,
    source: SOURCE, messageId: aviso.messageId, rawExcerpt: aviso.rawExcerpt,
    kind: transfer ? "transfer_out" : "purchase",
    // Recorded and shown in both modes; in observe mode it never blocks,
    // quarantines or changes totals.
    senderAuth
  }).inserted;
}
