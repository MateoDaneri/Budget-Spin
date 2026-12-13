import { constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";

/**
 * Bearer tokens for the ingest routes, separate from the session secret:
 * - `/api/ingest/itau` and `/api/ingest/splitwise` use {@link TRIGGER_TOKEN_FILE}
 *   (override: `INGEST_TOKEN`).
 * - `/api/ingest/receipts` uses {@link RECEIPT_INGEST_TOKEN_FILE}
 *   (override: `RECEIPT_INGEST_TOKEN`), isolated from the scheduler token so a
 *   workstation token leak cannot trigger IMAP or Splitwise passes.
 */
export const TRIGGER_TOKEN_FILE = "/app/data/ingest-token";
export const RECEIPT_INGEST_TOKEN_FILE = "/app/data/receipt-ingest-token";
export const MAX_TOKEN_FILE_BYTES = 512;

const TOKEN_FORMAT = /^[A-Za-z0-9_-]{32,256}$/;
// Former example value: it matches the format, so it must be rejected explicitly.
const KNOWN_PLACEHOLDERS = new Set(["replace-with-a-long-random-token"]);

/** A configured token that fails this check makes the routes fail closed (503). */
export function isValidTriggerToken(token: string): boolean {
  return TOKEN_FORMAT.test(token) && !KNOWN_PLACEHOLDERS.has(token);
}

/**
 * Reads and validates a private token file fail-closed: refuses symlinks
 * (`O_NOFOLLOW`), FIFOs (`O_NONBLOCK`), non-regular files, group/world-accessible
 * permissions (`mode & 0o077 !== 0`), files exceeding {@link MAX_TOKEN_FILE_BYTES},
 * and tokens failing {@link isValidTriggerToken}. Returns `undefined` on `ENOENT`.
 */
export async function readPrivateTokenFile(file: string): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    // O_NOFOLLOW: a symlink is refused rather than followed. The checks run on
    // the opened descriptor, so the file cannot be swapped between check and read.
    // O_NONBLOCK: a FIFO planted in its place cannot hang the request.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed default paths; parameter exists only for tests, never request input
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Invalid trigger credential permissions.");
    if (stat.size > MAX_TOKEN_FILE_BYTES) throw new Error("Invalid trigger credential.");
    const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_TOKEN_FILE_BYTES) throw new Error("Invalid trigger credential.");
    const token = buffer.subarray(0, offset).toString("utf8").trim();
    if (!isValidTriggerToken(token)) throw new Error("Invalid trigger credential.");
    return token;
  } finally {
    await handle.close();
  }
}

/**
 * Returns the configured token from `envName` (when set) or `file`, `undefined`
 * when neither is configured, or throws when configured but unusable.
 * Callers map both `undefined` and a throw to 503.
 */
export async function readConfiguredToken(envName: "INGEST_TOKEN" | "RECEIPT_INGEST_TOKEN", file: string): Promise<string | undefined> {
  const configured = process.env[envName];
  if (configured) {
    // Never fall back to the file when the variable is invalid, so a
    // misconfiguration is visible instead of silently changing source.
    if (!isValidTriggerToken(configured)) throw new Error("Invalid trigger credential.");
    return configured;
  }
  return readPrivateTokenFile(file);
}

/**
 * Returns the scheduler trigger token (`INGEST_TOKEN` or `/app/data/ingest-token`).
 */
export async function triggerToken(file: string = TRIGGER_TOKEN_FILE): Promise<string | undefined> {
  return readConfiguredToken("INGEST_TOKEN", file);
}

/**
 * Returns the dedicated receipt ingest token (`RECEIPT_INGEST_TOKEN` or `/app/data/receipt-ingest-token`).
 */
export async function receiptIngestToken(file: string = RECEIPT_INGEST_TOKEN_FILE): Promise<string | undefined> {
  return readConfiguredToken("RECEIPT_INGEST_TOKEN", file);
}
