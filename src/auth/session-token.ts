// Session cookie verification for the proxy (Web Crypto only, no Node APIs).
//
// The cookie is `userId.expiresAt.signature`, signed by signSession() in
// src/auth/session.ts with HMAC-SHA256 and encoded as base64url without
// padding. The signature is checked with crypto.subtle.verify, which compares
// in constant time, instead of comparing strings (whose early exit leaks how
// many leading characters matched). Anything malformed fails closed.

// Same value as LOCAL_USER_ID in src/db/repository.ts; not imported so the
// proxy does not pull the SQLite module into its bundle.
const AUTH_USER_ID = "mdaneri";
const SIGNATURE_BYTES = 32; // SHA-256 output
// 32 bytes = 256 bits = 43 base64url characters without padding: 42 full
// characters carry 252 bits and the last one carries the remaining 4 data bits
// plus 2 padding bits, which must be zero (canonical form: A, E, I, M, …).
// This rejects look-alike encodings of the same bytes.
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export async function verifySessionToken(value: string, now: number = Date.now()): Promise<boolean> {
  try {
    const parts = value.split(".");
    if (parts.length !== 3) {
      return false;
    }

    const [userId, expiresAtRaw, providedSignature] = parts;
    const expiresAt = Number(expiresAtRaw);
    if (userId !== AUTH_USER_ID || !Number.isFinite(expiresAt) || expiresAt < now) {
      return false;
    }

    const signatureBytes = decodeSignature(providedSignature);
    if (!signatureBytes) {
      return false;
    }

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(authSecret()),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify("HMAC", key, signatureBytes, new TextEncoder().encode(`${userId}.${expiresAtRaw}`));
  } catch {
    return false;
  }
}

/** Strict base64url (no padding) decoding of a 32-byte signature; null on any deviation. */
export function decodeSignature(encoded: string): Uint8Array<ArrayBuffer> | null {
  if (typeof encoded !== "string" || !SIGNATURE_PATTERN.test(encoded)) {
    return null;
  }

  const bytes = new Uint8Array(SIGNATURE_BYTES);
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of encoded) {
    const sextet = BASE64URL_ALPHABET.indexOf(char);
    if (sextet < 0) {
      return null;
    }
    buffer = ((buffer << 6) | sextet) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (index >= SIGNATURE_BYTES) {
        return null;
      }
      bytes[index++] = (buffer >> bits) & 0xff;
    }
  }

  return index === SIGNATURE_BYTES ? bytes : null;
}

function authSecret() {
  return process.env.BUDGETSPIN_AUTH_SECRET ?? "budgetspin-local-dev-secret";
}
