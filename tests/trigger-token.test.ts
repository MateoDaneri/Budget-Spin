/* eslint-disable security/detect-non-literal-fs-filename -- Test-only temporary files. */
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isValidTriggerToken, MAX_TOKEN_FILE_BYTES, triggerToken } from "@/src/ingest/trigger-token";

// Synthetic values only; never a real credential.
const TOKEN = "Synthetic_Token-0123456789abcdefghijklmnop";
let directory: string;
let file: string;

beforeEach(() => {
  delete process.env.INGEST_TOKEN;
  directory = mkdtempSync(path.join(tmpdir(), "trigger-token-"));
  file = path.join(directory, "ingest-token");
});

afterEach(() => {
  delete process.env.INGEST_TOKEN;
  rmSync(directory, { recursive: true, force: true });
});

async function writeToken(value: string, mode = 0o600): Promise<void> {
  await writeFile(file, value, { mode });
  await chmod(file, mode); // writeFile's mode is filtered by the umask
}

describe("trigger token format", () => {
  it("rejects placeholders, short values and characters outside the set", () => {
    expect(isValidTriggerToken("replace-with-a-long-random-token")).toBe(false);
    expect(isValidTriggerToken("too-short-token")).toBe(false);
    expect(isValidTriggerToken("synthetic token with spaces 0123456789")).toBe(false);
    expect(isValidTriggerToken("<generate-with-openssl-rand-base64-48>")).toBe(false);
    expect(isValidTriggerToken(TOKEN)).toBe(true);
  });
});

describe("trigger token from the private file", () => {
  it("is not configured when the file is missing", async () => {
    await expect(triggerToken(file)).resolves.toBeUndefined();
  });

  it("reads a private file and ignores a trailing newline", async () => {
    await writeToken(`${TOKEN}\n`);
    await expect(triggerToken(file)).resolves.toBe(TOKEN);
  });

  it("fails closed on group or world permissions", async () => {
    for (const mode of [0o640, 0o604]) {
      await writeToken(TOKEN, mode);
      await expect(triggerToken(file)).rejects.toThrow("Invalid trigger credential permissions.");
    }
  });

  it("fails closed on a malformed file token", async () => {
    await writeToken("replace-with-a-long-random-token");
    await expect(triggerToken(file)).rejects.toThrow("Invalid trigger credential.");
  });

  it("fails closed on an oversized token file (> MAX_TOKEN_FILE_BYTES)", async () => {
    // Valid token padded with trailing whitespace past the 512-byte bound.
    const oversized = `${TOKEN}${" ".repeat(MAX_TOKEN_FILE_BYTES)}`;
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_TOKEN_FILE_BYTES);
    await writeToken(oversized);
    await expect(triggerToken(file)).rejects.toThrow("Invalid trigger credential.");
  });

  it("refuses a symlink, even to a private file", async () => {
    const real = path.join(directory, "real-token");
    await writeFile(real, TOKEN, { mode: 0o600 });
    await chmod(real, 0o600);
    await symlink(real, file);
    await expect(triggerToken(file)).rejects.toThrow();
  });

  it("refuses a directory in place of the file", async () => {
    await mkdir(file, { mode: 0o700 });
    await expect(triggerToken(file)).rejects.toThrow("Invalid trigger credential permissions.");
  });
});

describe("trigger token from the environment (legacy override)", () => {
  it("takes precedence over the file", async () => {
    await writeToken("Other_Synthetic_Token-0123456789abcdefgh");
    process.env.INGEST_TOKEN = TOKEN;
    await expect(triggerToken(file)).resolves.toBe(TOKEN);
  });

  it("does not fall back to the file when the variable is invalid", async () => {
    await writeToken(TOKEN);
    process.env.INGEST_TOKEN = "too-short-token";
    await expect(triggerToken(file)).rejects.toThrow("Invalid trigger credential.");
  });
});
