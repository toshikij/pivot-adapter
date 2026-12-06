import { createHash, timingSafeEqual } from "node:crypto";
import { PivotCallbackError, PivotResponseError } from "./errors.js";
import { CallbackEnvelopeSchema, parsePaymentSession, parseRefund, type PaymentSession, type Refund } from "./schemas.js";

export type HeadersLike = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface CallbackInput {
  headers: HeadersLike;
  /** The raw request body exactly as received. */
  body: string | Uint8Array | ArrayBuffer;
}

/** Callbacks larger than this are refused (a real one is a few KB). */
export const MAX_CALLBACK_BYTES = 1_000_000;

export const PAYMENT_CALLBACK_EVENTS = ["PAYMENT.PROCESSING", "PAYMENT.PAID", "CHARGE.SUCCESS", "PAYMENT.CANCELLED", "PAYMENT.EXPIRED"] as const;
export type PaymentCallbackEvent = (typeof PAYMENT_CALLBACK_EVENTS)[number];

export const REFUND_CALLBACK_EVENTS = ["REFUND.PENDING", "REFUND.WAITING_BANK_TRANSFER", "REFUND.SUCCESS", "REFUND.FAILED"] as const;
export type RefundCallbackEvent = (typeof REFUND_CALLBACK_EVENTS)[number];

/** Pivot's docs spell this event "TRANFER"; accept both spellings. */
const EVENT_ALIASES: Readonly<Record<string, string>> = Object.freeze({ "REFUND.WAITING_BANK_TRANFER": "REFUND.WAITING_BANK_TRANSFER" });

export type VerifiedCallback =
  | { kind: "payment"; event: PaymentCallbackEvent; session: PaymentSession }
  | { kind: "refund"; event: RefundCallbackEvent; refund: Refund }
  /** An event this library does not know. Acknowledge it (2xx) and ignore it. */
  | { kind: "unknown"; event: string; data: Record<string, unknown> };

/**
 * All values of one header, case-insensitively. A fetch Headers object joins
 * repeated headers with ", ", so it always yields at most one value.
 */
export function readHeaderValues(headers: HeadersLike, name: string): string[] {
  if (typeof (headers as Headers).get === "function" && typeof (headers as Headers).forEach === "function") {
    const value = (headers as Headers).get(name);
    return value === null ? [] : [value];
  }
  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of Object.entries(headers as Record<string, string | readonly string[] | undefined>)) {
    if (key.toLowerCase() !== wanted || value === undefined) continue;
    if (typeof value === "string") values.push(value);
    else values.push(...value);
  }
  return values;
}

const VISIBLE_ASCII = /^[\x21-\x7E]+$/;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Checks the X-API-Key header against your Callback API Key in constant time.
 * Throws PivotCallbackError (answer 401) if it is missing or wrong.
 */
export function verifyCallbackApiKey(headers: HeadersLike, callbackApiKey: string): void {
  if (typeof callbackApiKey !== "string" || !VISIBLE_ASCII.test(callbackApiKey)) {
    throw new TypeError("callbackApiKey must be a non-empty string of visible ASCII characters");
  }
  const values = readHeaderValues(headers, "x-api-key").filter((v) => v !== "");
  const received = values[0];
  if (received === undefined) throw new PivotCallbackError("missing_api_key", "Callback has no X-API-Key header");
  if (new Set(values).size > 1) throw new PivotCallbackError("invalid_api_key", "Callback has conflicting X-API-Key headers");
  // Hash both sides so the comparison is constant time regardless of length.
  // A header with other characters cannot match, and UTF-8 encoding would map
  // distinct unpaired surrogates to the same bytes, so it is refused outright.
  if (!VISIBLE_ASCII.test(received) || !timingSafeEqual(digest(received), digest(callbackApiKey))) {
    throw new PivotCallbackError("invalid_api_key", "Callback X-API-Key does not match");
  }
}

function bodyToText(body: CallbackInput["body"]): string {
  let bytes: Uint8Array;
  if (typeof body === "string") {
    if (Buffer.byteLength(body, "utf8") > MAX_CALLBACK_BYTES) throw new PivotCallbackError("body_too_large", "Callback body is too large");
    // Same as the byte path, where TextDecoder drops a leading BOM.
    return body.startsWith("\uFEFF") ? body.slice(1) : body;
  }
  if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
  else if (body instanceof Uint8Array) bytes = body;
  else throw new PivotCallbackError("invalid_payload", "Callback body must be a string, Uint8Array or ArrayBuffer");
  if (bytes.byteLength > MAX_CALLBACK_BYTES) throw new PivotCallbackError("body_too_large", "Callback body is too large");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new PivotCallbackError("invalid_payload", "Callback body is not valid UTF-8", { cause });
  }
}

/** Parses a callback body. Call verifyCallbackApiKey first (verifyCallback does both). */
export function parseCallbackBody(body: CallbackInput["body"]): VerifiedCallback {
  const text = bodyToText(body);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    throw new PivotCallbackError("invalid_json", "Callback body is not valid JSON", { cause });
  }
  const envelope = CallbackEnvelopeSchema.safeParse(json);
  if (!envelope.success) throw new PivotCallbackError("invalid_payload", "Callback must be an object with event and data");
  const raw = envelope.data.event;
  // Own properties only: "constructor" or "__proto__" must stay plain strings.
  const event = Object.hasOwn(EVENT_ALIASES, raw) ? (EVENT_ALIASES[raw] as string) : raw;
  const data = envelope.data.data;
  try {
    if ((PAYMENT_CALLBACK_EVENTS as readonly string[]).includes(event)) {
      return { kind: "payment", event: event as PaymentCallbackEvent, session: parsePaymentSession(data) };
    }
    if ((REFUND_CALLBACK_EVENTS as readonly string[]).includes(event)) {
      return { kind: "refund", event: event as RefundCallbackEvent, refund: parseRefund(data) };
    }
  } catch (cause) {
    throw new PivotCallbackError("invalid_payload", `Callback ${event} has an invalid payload: ${(cause as PivotResponseError).message}`, { cause });
  }
  return { kind: "unknown", event, data };
}

/** Verifies the X-API-Key header, then parses the body. */
export function verifyCallback(input: CallbackInput, callbackApiKey: string): VerifiedCallback {
  verifyCallbackApiKey(input.headers, callbackApiKey);
  return parseCallbackBody(input.body);
}
