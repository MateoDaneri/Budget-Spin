import { constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";

/**
 * Bearer token for the scheduler trigger routes (`/api/ingest/itau`,
 * `/api/ingest/splitwise`), separate from the session secret.
 *
 * Source of truth: the private file {@link TRIGGER_TOKEN_FILE} in the data
 * volume, staged by `scripts/install-ingest-token.py` together with the host
 * file the Compose sidecars mount read-only. Both hold the same value.
 *
 * `INGEST_TOKEN` in the environment still takes precedence (tests and older
 * installs). The installer refuses to run while it is set: a variable that
 * differs from the file would make every sidecar call answer 401.
 */
export const TRIGGER_TOKEN_FILE = "/app/data/ingest-token";

const TOKEN_FORMAT = /^[A-Za-z0-9_-]{32,256}$/;
// Former example value: it matches the format, so it must be rejected explicitly.
const KNOWN_PLACEHOLDERS = new Set(["replace-with-a-long-random-token"]);

/** A configured token that fails this check makes the routes fail closed (503). */
export function isValidTriggerToken(token: string): boolean {
  return TOKEN_FORMAT.test(token) && !KNOWN_PLACEHOLDERS.has(token);
}

/**
 * Returns the configured token, `undefined` when none is configured (no
 * variable and no file), or throws when one is configured but unusable: an
 * invalid value, a file that is not a private regular file, or a symlink.
 * Callers map both `undefined` and a throw to 503.
 */
export async function triggerToken(file: string = TRIGGER_TOKEN_FILE): Promise<string | undefined> {
  const configured = process.env.INGEST_TOKEN;
  if (configured) {
    // Never fall back to the file when the variable is invalid, so a
    // misconfiguration is visible instead of silently changing source.
    if (!isValidTriggerToken(configured)) throw new Error("Invalid trigger credential.");
    return configured;
  }
  let handle: FileHandle;
  try {
    // O_NOFOLLOW: a symlink is refused rather than followed. The checks run on
    // the opened descriptor, so the file cannot be swapped between check and read.
    // O_NONBLOCK: a FIFO planted in its place cannot hang the request.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed default path; the parameter exists only for tests, never request input
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Invalid trigger credential permissions.");
    const token = (await handle.readFile("utf8")).trim();
    if (!isValidTriggerToken(token)) throw new Error("Invalid trigger credential.");
    return token;
  } finally {
    await handle.close();
  }
}
