/* eslint-disable security/detect-non-literal-fs-filename -- Test-only temporary files. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isValidTriggerToken, MAX_TOKEN_FILE_BYTES, receiptIngestToken, triggerToken } from "@/src/ingest/trigger-token";

// Synthetic values only; never a real credential.
const TOKEN = "Synthetic_Token-0123456789abcdefghijklmnop";
const RECEIPT_TOKEN = `test-receipt-${"b".repeat(28)}`;
let directory: string;
let file: string;
let receiptFile: string;

beforeEach(() => {
  delete process.env.INGEST_TOKEN;
  delete process.env.RECEIPT_INGEST_TOKEN;
  directory = mkdtempSync(path.join(tmpdir(), "trigger-token-"));
  file = path.join(directory, "ingest-token");
  receiptFile = path.join(directory, "receipt-ingest-token");
});

afterEach(() => {
  delete process.env.INGEST_TOKEN;
  delete process.env.RECEIPT_INGEST_TOKEN;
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

describe("receipt ingest token", () => {
  it("is isolated from INGEST_TOKEN and reads its own private file", async () => {
    process.env.INGEST_TOKEN = TOKEN;
    await expect(receiptIngestToken(receiptFile)).resolves.toBeUndefined();

    await writeFile(receiptFile, `${RECEIPT_TOKEN}\n`, { mode: 0o600 });
    await chmod(receiptFile, 0o600);
    await expect(receiptIngestToken(receiptFile)).resolves.toBe(RECEIPT_TOKEN);
  });

  it("supports RECEIPT_INGEST_TOKEN override and fails closed when invalid", async () => {
    process.env.RECEIPT_INGEST_TOKEN = RECEIPT_TOKEN;
    await expect(receiptIngestToken(receiptFile)).resolves.toBe(RECEIPT_TOKEN);

    process.env.RECEIPT_INGEST_TOKEN = "replace-with-a-long-random-token";
    await expect(receiptIngestToken(receiptFile)).rejects.toThrow("Invalid trigger credential.");
  });

  it("fails closed on loose permissions or symlinks", async () => {
    await writeFile(receiptFile, RECEIPT_TOKEN, { mode: 0o640 });
    await chmod(receiptFile, 0o640);
    await expect(receiptIngestToken(receiptFile)).rejects.toThrow("Invalid trigger credential permissions.");

    rmSync(receiptFile, { force: true });
    const real = path.join(directory, "real-receipt-token");
    await writeFile(real, RECEIPT_TOKEN, { mode: 0o600 });
    await chmod(real, 0o600);
    await symlink(real, receiptFile);
    await expect(receiptIngestToken(receiptFile)).rejects.toThrow();
  });
});

const INSTALLER_URL = pathToFileURL(path.resolve("scripts/install-provider-secret.mjs")).href;

function runInstallProviderSecret(opts: {
  kind: string;
  replace: boolean;
  raw: string;
  targets: Record<string, string>;
}): void {
  const script = `
    import { installProviderSecret } from ${JSON.stringify(INSTALLER_URL)};
    const payload = JSON.parse(process.argv[1]);
    await installProviderSecret({
      kind: payload.kind,
      replace: payload.replace,
      rawBytes: Buffer.from(payload.raw, "utf8"),
      targets: payload.targets
    });
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(opts)], {
    stdio: "pipe"
  });
}

describe("install-provider-secret.mjs", () => {
  it("installs a receipts token atomically with 0600, refuses overwrite without --replace, and replaces with --replace", async () => {
    const targets = { splitwise: path.join(directory, "splitwise-api-key"), receipts: receiptFile };
    runInstallProviderSecret({ kind: "receipts", replace: false, raw: `${RECEIPT_TOKEN}\n`, targets });

    const st = await stat(receiptFile);
    expect(st.mode & 0o777).toBe(0o600);
    expect((await readFile(receiptFile, "utf8")).trim()).toBe(RECEIPT_TOKEN);
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    expect(() => runInstallProviderSecret({ kind: "receipts", replace: false, raw: TOKEN, targets })).toThrow();
    expect((await readFile(receiptFile, "utf8")).trim()).toBe(RECEIPT_TOKEN);
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    runInstallProviderSecret({ kind: "receipts", replace: true, raw: TOKEN, targets });
    expect((await readFile(receiptFile, "utf8")).trim()).toBe(TOKEN);
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects placeholders, invalid formats, and oversized inputs without leaving temp files", () => {
    const targets = { splitwise: path.join(directory, "splitwise-api-key"), receipts: receiptFile };
    for (const bad of [
      "replace-with-a-long-random-token",
      "short",
      "contains spaces 0123456789abcdefghijkl",
      `${RECEIPT_TOKEN}${" ".repeat(MAX_TOKEN_FILE_BYTES)}`
    ]) {
      expect(() => runInstallProviderSecret({ kind: "receipts", replace: false, raw: bad, targets })).toThrow();
    }
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
