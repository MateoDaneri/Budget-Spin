import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  ingestReceipts,
  MAX_RECEIPT_PAYLOAD_BYTES,
  ReceiptPayloadError,
  validateReceiptPayload
} from "@/src/ingest/ingest-receipts";
import { receiptIngestToken } from "@/src/ingest/trigger-token";

// Triggered by the local Mac receipt-sync client (POST with dedicated bearer token).
// Separate from the scheduler trigger token so a workstation token leak cannot
// trigger IMAP or Splitwise passes.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Guards a single Node process. Multiple app replicas would need a shared lock.
let receiptIngestRunning = false;

export async function POST(request: Request) {
  let token: string | undefined;
  try {
    token = await receiptIngestToken();
  } catch {
    return NextResponse.json({ error: "Receipt ingest is not configured." }, { status: 503 });
  }
  if (!token) {
    return NextResponse.json({ error: "Receipt ingest is not configured." }, { status: 503 });
  }

  if (!isAuthorized(request, token)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  if (!isJsonContentType(request.headers.get("content-type"))) {
    return NextResponse.json({ error: "Unsupported media type." }, { status: 415 });
  }

  const bodyResult = await readBoundedBody(request, MAX_RECEIPT_PAYLOAD_BYTES);
  if (bodyResult.kind === "too-large") {
    return NextResponse.json({ error: "Payload too large." }, { status: 413 });
  }
  if (bodyResult.kind === "missing") {
    return NextResponse.json({ error: "Invalid receipt payload." }, { status: 400 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyResult.text);
    validateReceiptPayload(parsed);
  } catch {
    return NextResponse.json({ error: "Invalid receipt payload." }, { status: 400 });
  }

  if (receiptIngestRunning) {
    return NextResponse.json({ error: "Receipt ingest already running." }, { status: 409 });
  }
  receiptIngestRunning = true;

  try {
    const summary = await Promise.resolve(ingestReceipts(parsed));
    return NextResponse.json({ ok: true, ...summary });
  } catch (error) {
    if (error instanceof ReceiptPayloadError) {
      return NextResponse.json({ error: "Invalid receipt payload." }, { status: 400 });
    }
    return NextResponse.json({ ok: false, error: "Receipt ingest failed." }, { status: 500 });
  } finally {
    receiptIngestRunning = false;
  }
}

function isAuthorized(request: Request, token: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) {
    return false;
  }
  const provided = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(token);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

function isJsonContentType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/json";
}

async function readBoundedBody(
  request: Request,
  maxBytes: number
): Promise<{ kind: "ok"; text: string } | { kind: "too-large" } | { kind: "missing" }> {
  if (!request.body) {
    return { kind: "missing" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { kind: "too-large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    return { kind: "missing" };
  }
  return { kind: "ok", text: Buffer.concat(chunks, total).toString("utf8") };
}
