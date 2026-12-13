/* eslint-disable security/detect-non-literal-fs-filename -- The output path is selected from fixed constants. */
import crypto from "node:crypto";
import { constants } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_TARGETS = {
  splitwise: "/app/data/splitwise-api-key",
  receipts: "/app/data/receipt-ingest-token"
};

const RECEIPT_TOKEN_FORMAT = /^[A-Za-z0-9_-]{32,256}$/;
const KNOWN_PLACEHOLDERS = new Set(["replace-with-a-long-random-token"]);
const MAX_RECEIPT_TOKEN_BYTES = 512;
const MAX_SPLITWISE_BYTES = 16384;

function validateCredential(kind, rawBytes) {
  const contents = rawBytes.toString("utf8");
  const trimmed = contents.trim();
  if (kind === "receipts") {
    if (rawBytes.length > MAX_RECEIPT_TOKEN_BYTES) {
      throw new Error("Receipt ingest token is too large.");
    }
    if (!RECEIPT_TOKEN_FORMAT.test(trimmed) || KNOWN_PLACEHOLDERS.has(trimmed)) {
      throw new Error("Invalid receipt ingest token format.");
    }
    return `${trimmed}\n`;
  }
  if (rawBytes.length > MAX_SPLITWISE_BYTES) {
    throw new Error("Credential input is too large.");
  }
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error("Invalid Splitwise credential format.");
  }
  return contents;
}

export async function installProviderSecret({ kind, replace = false, rawBytes, targets = DEFAULT_TARGETS }) {
  if (!Object.hasOwn(targets, kind)) {
    throw new Error("Specify splitwise or receipts.");
  }
  const target = targets[kind];
  const payload = validateCredential(kind, rawBytes);
  const dir = path.dirname(target);
  const base = path.basename(target);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);

  let handle;
  let tmpCreated = false;
  try {
    handle = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    tmpCreated = true;
    await handle.chmod(0o600);
    if (process.getuid?.() === 0) {
      await handle.chown(1000, 1000);
    }
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;

    if (replace) {
      await rename(tmpPath, target);
      tmpCreated = false;
    } else {
      await link(tmpPath, target);
      await unlink(tmpPath);
      tmpCreated = false;
    }
  } finally {
    if (handle) {
      try { await handle.close(); } catch { /* ignore */ }
    }
    if (tmpCreated) {
      try { await unlink(tmpPath); } catch { /* ignore */ }
    }
  }
}

async function readStdin(maxBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Credential input is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function main() {
  const args = process.argv.slice(2);
  const kind = args[0];
  const rest = args.slice(1);
  let replace = false;
  for (const arg of rest) {
    if (arg === "--replace" && !replace) {
      replace = true;
    } else {
      throw new Error("Usage: node install-provider-secret.mjs <splitwise|receipts> [--replace]");
    }
  }
  if (!kind || !Object.hasOwn(DEFAULT_TARGETS, kind)) {
    throw new Error("Specify splitwise or receipts.");
  }
  const maxBytes = kind === "receipts" ? MAX_RECEIPT_TOKEN_BYTES : MAX_SPLITWISE_BYTES;
  const rawBytes = await readStdin(maxBytes);
  await installProviderSecret({ kind, replace, rawBytes });
  console.log("Credential stored privately.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
