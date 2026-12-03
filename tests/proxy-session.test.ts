import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { proxy } from "@/proxy";
import { AUTH_USER_ID, signSession } from "@/src/auth/session";
import { decodeSignature, verifySessionToken } from "@/src/auth/session-token";

const SECRET = "test-secret-for-proxy-session";

function sign(payload: string, secret = SECRET) {
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

function parts(token: string) {
  const [userId, expiresAt, signature] = token.split(".");
  return { userId, expiresAt, signature };
}

afterEach(() => {
  delete process.env.BUDGETSPIN_AUTH_SECRET;
});

describe("verifySessionToken (proxy, Web Crypto)", () => {
  it("accepts a cookie produced by signSession", async () => {
    process.env.BUDGETSPIN_AUTH_SECRET = SECRET;
    const token = signSession(AUTH_USER_ID, Date.now() + 60_000);
    expect(await verifySessionToken(token)).toBe(true);
  });

  it("accepts signSession output with the development fallback secret too", async () => {
    expect(await verifySessionToken(signSession(AUTH_USER_ID, Date.now() + 60_000))).toBe(true);
  });

  it("rejects a tampered signature, payload or secret", async () => {
    process.env.BUDGETSPIN_AUTH_SECRET = SECRET;
    const expiresAt = Date.now() + 60_000;
    const token = sign(`${AUTH_USER_ID}.${expiresAt}`);
    const { signature } = parts(token);
    const flipped = signature.slice(0, 5) + (signature[5] === "A" ? "B" : "A") + signature.slice(6);
    expect(await verifySessionToken(`${AUTH_USER_ID}.${expiresAt}.${flipped}`)).toBe(false);
    expect(await verifySessionToken(`${AUTH_USER_ID}.${expiresAt + 1}.${signature}`)).toBe(false);
    expect(await verifySessionToken(sign(`${AUTH_USER_ID}.${expiresAt}`, "another-secret"))).toBe(false);
    expect(await verifySessionToken(sign(`someone-else.${expiresAt}`))).toBe(false);
  });

  it("rejects expired sessions even with a valid signature", async () => {
    process.env.BUDGETSPIN_AUTH_SECRET = SECRET;
    const now = Date.now();
    expect(await verifySessionToken(sign(`${AUTH_USER_ID}.${now - 1}`), now)).toBe(false);
    expect(await verifySessionToken(sign(`${AUTH_USER_ID}.not-a-number`), now)).toBe(false);
  });

  it("fails closed on wrong-length and malformed base64url signatures", async () => {
    process.env.BUDGETSPIN_AUTH_SECRET = SECRET;
    const expiresAt = Date.now() + 60_000;
    const { signature } = parts(sign(`${AUTH_USER_ID}.${expiresAt}`));
    const standardBase64 = Buffer.from(signature, "base64url").toString("base64");
    for (const candidate of [
      "",
      "forged",
      signature.slice(0, 42), // one character short
      `${signature}A`, // one character long
      `${signature}=`, // padding is not produced by signSession
      standardBase64, // "+", "/" and "=" are not base64url
      `${signature.slice(0, 42)}!`,
      `${signature.slice(0, 20)} ${signature.slice(21)}`,
      "A".repeat(86) // a 64-byte value
    ]) {
      expect(await verifySessionToken(`${AUTH_USER_ID}.${expiresAt}.${candidate}`), candidate).toBe(false);
    }
    expect(await verifySessionToken(`${AUTH_USER_ID}.${expiresAt}`)).toBe(false);
    expect(await verifySessionToken(`${AUTH_USER_ID}.${expiresAt}.${signature}.extra`)).toBe(false);
  });

  it("decodes only canonical 32-byte base64url values", () => {
    const bytes = Buffer.from(Array.from({ length: 32 }, (_, index) => index * 7));
    const encoded = bytes.toString("base64url");
    const decoded = decodeSignature(encoded);
    expect(decoded).not.toBeNull();
    expect(Buffer.from(decoded!)).toEqual(bytes);
    // Same bytes, different last character (non-zero trailing bits): rejected.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(encoded[42]);
    expect(decodeSignature(encoded.slice(0, 42) + alphabet[last + 1])).toBeNull();
  });
});

describe("proxy with a session cookie", () => {
  it("lets a request with a signSession cookie through", async () => {
    process.env.BUDGETSPIN_AUTH_SECRET = SECRET;
    const cookie = signSession(AUTH_USER_ID, Date.now() + 60_000);
    const response = await proxy(new NextRequest("http://localhost/api/fx-rate", { headers: { cookie: `budgetspin_session=${cookie}` } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("answers 401 for a cookie with a tampered signature", async () => {
    process.env.BUDGETSPIN_AUTH_SECRET = SECRET;
    const cookie = signSession(AUTH_USER_ID, Date.now() + 60_000);
    const tampered = `${cookie.slice(0, -2)}${cookie.endsWith("AA") ? "QA" : "AA"}`;
    const response = await proxy(new NextRequest("http://localhost/api/fx-rate", { headers: { cookie: `budgetspin_session=${tampered}` } }));
    expect(response.status).toBe(401);
  });
});
