/**
 * Regression tests from an independent review. Each reproduces a bug that was
 * found and fixed; they must keep passing.
 */
import { describe, expect, it } from "vitest";
import { parseCallbackBody, verifyCallbackApiKey } from "../src/callbacks.js";
import { PivotCallbackError } from "../src/errors.js";
import { toMinorUnits } from "../src/money.js";
import { buildConfirmRequest, buildCreatePaymentRequest } from "../src/requests.js";
import { paymentInput } from "./helpers.js";

const NOW = Date.parse("2026-12-06T00:00:00Z");
const PAN = "4111111111111111";

function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

describe("callbacks: EVENT_ALIASES lookup walks Object.prototype (callbacks.ts:100)", () => {
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])("event %s comes back as a string", (event) => {
    const cb = parseCallbackBody(JSON.stringify({ event, data: {} }));
    // Actual: event is Object / Object.prototype.toString / Object.prototype, typed as string.
    expect(typeof cb.event).toBe("string");
    expect(cb.event).toBe(event);
  });
});

describe("requests: expiryAt is validated with ms but sent truncated to seconds (requests.ts:263, 326, 369)", () => {
  it("an expiry 1 ms in the future would be sent as `now` (already expired), so it is refused", () => {
    expect(() => buildCreatePaymentRequest(paymentInput({ expiryAt: new Date(NOW + 1) }), NOW)).toThrow(/expiryAt: must be in the future \(whole seconds\)/);
  });

  it("a string expiry with a fraction that truncates into the past is refused", () => {
    const now = Date.parse("2026-12-06T00:00:00.400Z");
    expect(() => buildCreatePaymentRequest(paymentInput({ expiryAt: "2026-12-06T00:00:00.900Z" }), now)).toThrow(/whole seconds/);
  });

  it("whatever is accepted is sent strictly after now", () => {
    for (const offset of [1000, 1001, 1999, 2000, 60_000]) {
      const built = buildCreatePaymentRequest(paymentInput({ expiryAt: new Date(NOW + offset) }), NOW);
      expect(Date.parse(built.body.expiryAt as string)).toBeGreaterThan(NOW);
    }
  });
});

describe("requests: Date expiryAt past year 9999 goes on the wire in a non-Pivot format (requests.ts:262-270)", () => {
  it("rejects or never sends +YYYYYY dates", () => {
    let sent: unknown;
    try {
      sent = buildCreatePaymentRequest(paymentInput({ expiryAt: new Date("+010000-01-01T00:00:00Z") }), NOW).body.expiryAt;
    } catch {
      return; // rejected: correct
    }
    // Actual: "+010000-01-01T00:00:00Z" is sent, which is not YYYY-MM-DDTHH:MM:SSZ.
    expect(sent).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});

describe("requests: raw card data detection is bypassable (requests.ts:205-209)", () => {
  // Pivot's backend is Go (zero time "0001-01-01T00:00:00Z", RFC3339Nano timestamps in the docs);
  // Go's encoding/json matches object keys case-insensitively, so "Number"/"CVC" are read as number/cvc.
  it.each(["Number", "NUMBER", "Cvc", "CVC", "ExpMonth", "NetworkTokenNumber"])("refuses card.%s (case variant Pivot would still read)", (key) => {
    expect(throws(() => buildConfirmRequest({ paymentMethod: { type: "CARD", card: { [key]: PAN } }, paymentMethodOptions: {} }))).toBe(true);
  });

  it.each(["cardNumber", "pan", "card_number"])("refuses a PAN under card.%s", (key) => {
    expect(throws(() => buildConfirmRequest({ paymentMethod: { type: "CARD", card: { [key]: PAN } }, paymentMethodOptions: {} }))).toBe(true);
  });

  it("refuses raw card data nested inside card or in paymentMethodOptions", () => {
    expect(throws(() => buildConfirmRequest({ paymentMethod: { type: "CARD", card: { token: "t", extra: { number: PAN } } }, paymentMethodOptions: {} }))).toBe(true);
    expect(throws(() => buildConfirmRequest({ paymentMethod: { type: "CARD", card: { token: "t" } }, paymentMethodOptions: { card: { number: PAN, cvc: "123" } } }))).toBe(true);
  });
});

describe("requests: shippingInfo.shippingFee money is never validated (requests.ts:297, looseRecord)", () => {
  it("rejects a negative / malformed shipping fee", () => {
    const input = paymentInput({
      orderInformation: {
        productDetails: [{ type: "PHYSICAL", quantity: 1, price: 49000 }],
        shippingInfo: { givenName: "R", shippingFee: { value: -100000.5, currency: "idr" } },
      },
    });
    // Actual: accepted and sent verbatim.
    expect(throws(() => buildCreatePaymentRequest(input, NOW))).toBe(true);
  });
});

describe("money: trailing-zero regex /0+$/ is quadratic (money.ts:82)", () => {
  it("rejects a long IDR amount string quickly", { timeout: 120_000 }, () => {
    // "1." + 100k zeros + "1": /0+$/ backtracks O(n^2) before the decimals check runs.
    const value = "1." + "0".repeat(100_000) + "1";
    const t = performance.now();
    expect(throws(() => toMinorUnits(value, "IDR"))).toBe(true);
    const ms = performance.now() - t;
    // Actual: several seconds of blocked event loop (~1 s at 50k zeros, ~4 s at 100k). A 1 MB callback can hold ~1M zeros.
    expect(ms).toBeLessThan(250);
  });
});

describe("callbacks: API key comparison is not injective for lone surrogates (callbacks.ts:51, 67)", () => {
  it("does not accept a different string as the key", () => {
    // Lone surrogates would all be encoded as U+FFFD by Buffer utf8, making the digests equal.
    // A non-ASCII configured key is refused as a misconfiguration; a non-ASCII header never matches.
    expect(() => verifyCallbackApiKey({ "x-api-key": "secret\uD800" }, "secret\uDFFF")).toThrow(TypeError);
    expect(() => verifyCallbackApiKey({ "x-api-key": "secret\uD800" }, "secret�")).toThrow(TypeError);
    expect(() => verifyCallbackApiKey({ "x-api-key": "secret\uD800" }, "secret")).toThrow(PivotCallbackError);
    expect(() => verifyCallbackApiKey({ "x-api-key": "secreté" }, "secret")).toThrow(PivotCallbackError);
  });
});

describe("callbacks: a BOM is handled differently for string and byte bodies (callbacks.ts:74-76 vs 83)", () => {
  it("treats the same payload the same way regardless of body type", () => {
    const payload = "﻿" + JSON.stringify({ event: "X.Y", data: {} });
    const asBytes = parseCallbackBody(new TextEncoder().encode(payload)).kind; // "unknown" (BOM stripped by TextDecoder)
    let asString: string;
    try {
      asString = parseCallbackBody(payload).kind;
    } catch (error) {
      asString = (error as PivotCallbackError).reason; // Actual: "invalid_json" -> 400, Pivot retries / drops the callback
    }
    expect(asString).toBe(asBytes);
  });
});
