import { describe, expect, it } from "vitest";
import { MAX_CALLBACK_BYTES, parseCallbackBody, readHeaderValues, verifyCallback, verifyCallbackApiKey } from "../src/callbacks.js";
import { PivotCallbackError } from "../src/errors.js";
import { refundData, sessionData } from "./helpers.js";

const KEY = "callback-key-123";

function reason(fn: () => unknown): { reason: string; httpStatus: number } {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PivotCallbackError);
    return { reason: (error as PivotCallbackError).reason, httpStatus: (error as PivotCallbackError).httpStatus };
  }
  throw new Error("expected PivotCallbackError");
}

describe("readHeaderValues", () => {
  it("reads fetch Headers", () => {
    expect(readHeaderValues(new Headers({ "X-API-Key": "a" }), "x-api-key")).toEqual(["a"]);
    expect(readHeaderValues(new Headers(), "x-api-key")).toEqual([]);
  });
  it("reads plain objects case-insensitively, including arrays", () => {
    expect(readHeaderValues({ "X-Api-Key": "a", "x-api-key": ["b", "c"], other: "z", missing: undefined }, "X-API-KEY")).toEqual(["a", "b", "c"]);
    expect(readHeaderValues({ "x-api-key": undefined }, "x-api-key")).toEqual([]);
  });
});

describe("verifyCallbackApiKey", () => {
  it("accepts the right key in any header casing and form", () => {
    expect(() => verifyCallbackApiKey({ "x-api-key": KEY }, KEY)).not.toThrow();
    expect(() => verifyCallbackApiKey({ "X-API-KEY": KEY }, KEY)).not.toThrow();
    expect(() => verifyCallbackApiKey({ "x-api-key": [KEY, KEY] }, KEY)).not.toThrow();
    expect(() => verifyCallbackApiKey(new Headers({ "X-API-Key": KEY }), KEY)).not.toThrow();
  });

  it.each([
    ["no header", {}, "missing_api_key"],
    ["empty header", { "x-api-key": "" }, "missing_api_key"],
    ["empty array", { "x-api-key": [] }, "missing_api_key"],
    ["wrong key", { "x-api-key": "nope" }, "invalid_api_key"],
    ["prefix of key", { "x-api-key": KEY.slice(0, -1) }, "invalid_api_key"],
    ["key plus suffix", { "x-api-key": KEY + "x" }, "invalid_api_key"],
    ["different case", { "x-api-key": KEY.toUpperCase() }, "invalid_api_key"],
    ["padded", { "x-api-key": ` ${KEY}` }, "invalid_api_key"],
    ["conflicting duplicates", { "x-api-key": [KEY, "other"] }, "invalid_api_key"],
    ["key in another header", { authorization: KEY }, "missing_api_key"],
  ])("rejects %s", (_, headers, expected) => {
    const r = reason(() => verifyCallbackApiKey(headers, KEY));
    expect(r.reason).toBe(expected);
    expect(r.httpStatus).toBe(401);
  });

  it("refuses an empty configured key", () => {
    expect(() => verifyCallbackApiKey({ "x-api-key": "" }, "")).toThrow(TypeError);
    expect(() => verifyCallbackApiKey({ "x-api-key": "a" }, undefined as never)).toThrow(TypeError);
  });
});

describe("parseCallbackBody", () => {
  const body = (event: string, data: unknown) => JSON.stringify({ event, data });

  it.each(["PAYMENT.PROCESSING", "PAYMENT.PAID", "CHARGE.SUCCESS", "PAYMENT.CANCELLED", "PAYMENT.EXPIRED"])("parses payment event %s", (event) => {
    const cb = parseCallbackBody(body(event, sessionData({ status: "PAID" })));
    expect(cb).toMatchObject({ kind: "payment", event });
    if (cb.kind === "payment") expect(cb.session.amount).toEqual({ value: 49000, currency: "IDR" });
  });

  it.each([
    ["REFUND.PENDING", "REFUND.PENDING"],
    ["REFUND.WAITING_BANK_TRANSFER", "REFUND.WAITING_BANK_TRANSFER"],
    ["REFUND.WAITING_BANK_TRANFER", "REFUND.WAITING_BANK_TRANSFER"],
    ["REFUND.SUCCESS", "REFUND.SUCCESS"],
    ["REFUND.FAILED", "REFUND.FAILED"],
  ])("parses refund event %s", (event, normalised) => {
    expect(parseCallbackBody(body(event, refundData()))).toMatchObject({ kind: "refund", event: normalised });
  });

  it("returns unknown events untouched so they can be acknowledged", () => {
    expect(parseCallbackBody(body("PAYOUT.DONE", { id: "x" }))).toEqual({ kind: "unknown", event: "PAYOUT.DONE", data: { id: "x" } });
    expect(parseCallbackBody(body("payment.paid", { id: "x" })).kind).toBe("unknown");
  });

  it("accepts Uint8Array and ArrayBuffer bodies", () => {
    const bytes = new TextEncoder().encode(body("PAYMENT.PAID", sessionData()));
    expect(parseCallbackBody(bytes).kind).toBe("payment");
    expect(parseCallbackBody(bytes.buffer.slice(0) as ArrayBuffer).kind).toBe("payment");
    expect(parseCallbackBody(Buffer.from(bytes)).kind).toBe("payment");
  });

  it.each([
    ["invalid JSON", "{", "invalid_json", 400],
    ["empty body", "", "invalid_json", 400],
    ["JSON array", "[]", "invalid_payload", 400],
    ["missing event", JSON.stringify({ data: {} }), "invalid_payload", 400],
    ["empty event", JSON.stringify({ event: "", data: {} }), "invalid_payload", 400],
    ["data not object", JSON.stringify({ event: "PAYMENT.PAID", data: [] }), "invalid_payload", 400],
    ["missing data", JSON.stringify({ event: "PAYMENT.PAID" }), "invalid_payload", 400],
    ["bad session", body("PAYMENT.PAID", { id: "x" }), "invalid_payload", 400],
    ["bad session amount", body("PAYMENT.PAID", sessionData({ amount: { value: "1.5", currency: "IDR" } })), "invalid_payload", 400],
    ["bad refund", body("REFUND.SUCCESS", { id: "x" }), "invalid_payload", 400],
  ])("rejects %s", (_, text, expected, status) => {
    const r = reason(() => parseCallbackBody(text));
    expect(r).toEqual({ reason: expected, httpStatus: status });
  });

  it("rejects invalid UTF-8 and unsupported body types", () => {
    expect(reason(() => parseCallbackBody(new Uint8Array([0xff, 0xfe, 0x7b])))).toEqual({ reason: "invalid_payload", httpStatus: 400 });
    expect(reason(() => parseCallbackBody({} as never)).reason).toBe("invalid_payload");
    expect(reason(() => parseCallbackBody(null as never)).reason).toBe("invalid_payload");
  });

  it("rejects bodies over the size limit (413), counting bytes not characters", () => {
    expect(reason(() => parseCallbackBody("x".repeat(MAX_CALLBACK_BYTES + 1)))).toEqual({ reason: "body_too_large", httpStatus: 413 });
    expect(reason(() => parseCallbackBody("é".repeat(MAX_CALLBACK_BYTES / 2 + 1))).reason).toBe("body_too_large");
    expect(reason(() => parseCallbackBody(new Uint8Array(MAX_CALLBACK_BYTES + 1))).reason).toBe("body_too_large");
    // Exactly at the limit is read (and then fails as JSON).
    expect(reason(() => parseCallbackBody("x".repeat(MAX_CALLBACK_BYTES))).reason).toBe("invalid_json");
  });
});

describe("verifyCallback", () => {
  it("checks the key before reading the body", () => {
    expect(reason(() => verifyCallback({ headers: {}, body: "garbage" }, KEY)).reason).toBe("missing_api_key");
    expect(verifyCallback({ headers: { "x-api-key": KEY }, body: JSON.stringify({ event: "PAYMENT.PAID", data: sessionData() }) }, KEY).kind).toBe("payment");
  });
});
