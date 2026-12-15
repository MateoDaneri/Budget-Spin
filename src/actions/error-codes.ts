// Fixed error codes for `?error=` redirects (MEJ-007).
//
// Server actions redirect with a short code; pages translate it to a fixed
// message. The query value itself is never rendered, so a crafted link cannot
// make the app display arbitrary text, and exception details (e.g. SQLite)
// never reach the URL, browser history or proxy logs.
//
// Not a "use server" module: it exports a class and constants, which a server
// action file cannot.

export const FORM_ERROR_MESSAGES = {
  "invalid-payment-profile": "Could not save the profile. Check the bill, currency and rules. Transfers need a bank and the destination's last 3 or 4 digits; merchants need an exact descriptor and an empty bank. Own accounts cannot be used. Unlink payments before changing the bill.",
  "payment-link-conflict": "Could not link that payment. Refresh and check that the profile is confirmed, the payment still matches only one bill, and neither the payment nor this bill month already has another link.",
  "missing-field": "A required field is missing. Fill in every required field and try again.",
  "invalid-number": "A numeric field has an invalid value.",
  "invalid-option": "One of the selected options is not valid.",
  "unknown-currency": "The selected currency is not configured.",
  "invalid-amount": "Amount must be a positive decimal number.",
  "invalid-fx-rate": "Enter an FX rate greater than zero for the selected currency.",
  "invalid-recurrence": "The custom recurrence is not valid. Check the interval (1 to 120) and the day.",
  "invalid-signed-amount": "Enter a decimal amount without thousands separators, with at most the currency's decimals. Use a leading minus for money out.",
  "invalid-date": "Enter a valid date that is not in the future.",
  "invalid-currency-code": "Currency code must be exactly three letters, like GBP.",
  "invalid-currency-details": "Currency name must be at most 64 characters and the symbol at most 8.",
  "invalid-minor-unit": "Minor unit must be a whole number from 0 to 6.",
  "currency-exists": "That currency already exists. Its minor unit cannot be changed because stored amounts depend on it.",
  "unauthorized": "Your session has expired. Sign in again.",
  "commitment-not-found": "That commitment could not be found.",
  "invalid-commitment-rule": "Could not save the rule. Check the currency, merchant or transfer destination. Own accounts cannot be used, and confirmed rules on manual obligations require an exact merchant or a transfer with bank and last 3 or 4 digits.",
  "transaction-not-trackable": "That movement cannot be tracked as a commitment.",
  "invalid-category": "The selected category is not valid.",
  "invalid-contact": "Could not save the contact name.",
  "invalid-review": "Invalid review decision.",
  "gemini-not-configured": "Gemini categorization is not configured on the server (set GEMINI_API_KEY).",
  "gemini-auth-failed": "Gemini rejected the configured API key (401/403). Check GEMINI_API_KEY on the server.",
  "gemini-model-unavailable": "The configured Gemini model is unavailable or retired (404). Update GEMINI_MODEL or deploy the latest default.",
  "gemini-rate-limited": "Gemini rate limit or quota reached (429). Wait a moment and try again.",
  "gemini-unavailable": "Gemini is temporarily overloaded (503). Wait a moment and try again.",
  "gemini-timeout": "Gemini took too long to respond. Please try again.",
  "gemini-invalid-response": "Gemini returned an incomplete or invalid classification payload. Please try again.",
  "gemini-categorize-failed": "Could not categorize merchants with Gemini right now. Please try again."
} as const;

export type FormErrorCode = keyof typeof FORM_ERROR_MESSAGES | "unexpected";

export type ActionResult<T = undefined> = T extends undefined
  ? { ok: true } | { ok: false; errorCode: FormErrorCode }
  : { ok: true; data: T } | { ok: false; errorCode: FormErrorCode };

export const GENERIC_FORM_ERROR = "Something went wrong. Please try again.";

export const LOGIN_ERROR_MESSAGES = {
  // Same text whether the user does not exist or the password is wrong.
  "invalid-credentials": "Invalid username or password.",
  "missing-field": "Fill in every field.",
  "password-mismatch": "Passwords do not match.",
  "weak-password": "Password must be at least 8 characters.",
  "setup-failed": "Could not set the password. Please try again."
} as const;

export type LoginErrorCode = keyof typeof LOGIN_ERROR_MESSAGES;

export const GENERIC_LOGIN_ERROR = "Could not sign in. Please try again.";

/**
 * A validation failure with a fixed code. `detail` (e.g. the field label) is
 * kept for server-side debugging only and never goes into the redirect.
 */
export class FormError extends Error {
  readonly code: FormErrorCode;

  constructor(code: FormErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "FormError";
    this.code = code;
  }
}

export function formErrorCode(error: unknown): FormErrorCode {
  return error instanceof FormError ? error.code : "unexpected";
}

/**
 * Translates a `?error=` value into a fixed message. Unknown values (including
 * crafted text, arrays from repeated parameters and prototype keys) get the
 * fallback; the input is never returned.
 */
export function errorMessageForCode(
  messages: Readonly<Record<string, string>>,
  code: unknown,
  fallback: string
): string | null {
  if (code === undefined || code === null || code === "") {
    return null;
  }

  if (typeof code === "string" && Object.hasOwn(messages, code)) {
    return messages[code];
  }

  return fallback;
}

export function formErrorMessage(code: unknown): string | null {
  return errorMessageForCode(FORM_ERROR_MESSAGES, code, GENERIC_FORM_ERROR);
}

export function loginErrorMessage(code: unknown): string | null {
  return errorMessageForCode(LOGIN_ERROR_MESSAGES, code, GENERIC_LOGIN_ERROR);
}

// Reconciliation choices on the dashboard (`?reconciliation=`), same rules as above.
export const RECONCILIATION_ERROR_MESSAGES = {
  "not-found": "That pair is no longer available.",
  "pair-changed": "That pair no longer matches.",
  "already-paired": "One side is already paired."
} as const;

export type ReconciliationErrorCode = keyof typeof RECONCILIATION_ERROR_MESSAGES | "unexpected";

export const GENERIC_RECONCILIATION_ERROR = "Could not save that choice. Try again.";

export class ReconciliationError extends Error {
  readonly code: ReconciliationErrorCode;

  constructor(code: ReconciliationErrorCode) {
    super(code);
    this.name = "ReconciliationError";
    this.code = code;
  }
}

export function reconciliationErrorCode(error: unknown): ReconciliationErrorCode {
  return error instanceof ReconciliationError ? error.code : "unexpected";
}

export function reconciliationErrorMessage(code: unknown): string | null {
  return errorMessageForCode(RECONCILIATION_ERROR_MESSAGES, code, GENERIC_RECONCILIATION_ERROR);
}
