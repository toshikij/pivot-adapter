import { describe, expect, it } from "vitest";
import { PivotValidationError } from "../src/errors.js";
import {
  buildCaptureRequest,
  buildConfirmRequest,
  buildCreatePaymentRequest,
  buildCreateRefundRequest,
  buildSimulateRequest,
  formatPivotDate,
  validateCancellationReason,
  validateClientReferenceId,
  validateList,
  validateResourceId,
  type CreatePaymentInput,
  type CreateRefundInput,
} from "../src/requests.js";
import { paymentInput } from "./helpers.js";

const NOW = Date.parse("2026-12-06T00:00:00Z");

function issuesOf(fn: () => unknown): { field: string; message: string }[] {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PivotValidationError);
    return [...(error as PivotValidationError).issues];
  }
  throw new Error("expected a validation error");
}

describe("buildCreatePaymentRequest", () => {
  it("builds the minimal REDIRECT body", () => {
    const input = paymentInput({ clientReferenceId: "order-1" });
    const built = buildCreatePaymentRequest(input, NOW);
    expect(built).toEqual({
      idempotencyKey: undefined,
      currency: "IDR",
      amountMinor: 49000n,
      body: {
        clientReferenceId: "order-1",
        amount: { value: 49000, currency: "IDR" },
        paymentType: "SINGLE",
        mode: "REDIRECT",
        redirectUrl: input.redirectUrl,
        customer: { givenName: "Rina", email: "rina@example.com" },
        orderInformation: { productDetails: [{ type: "DIGITAL", name: "Paket SKD", quantity: 1, price: { value: 49000, currency: "IDR" } }] },
      },
    });
  });

  it("passes every optional field through, normalising amounts and dates", () => {
    const built = buildCreatePaymentRequest(
      paymentInput({
        clientReferenceId: "A_b-9",
        amount: "49000.00",
        currency: "IDR",
        mode: "API",
        paymentMethod: { type: "QR" },
        paymentMethodOptions: { qr: { expiryAt: "2026-12-06T01:00:00Z" } },
        customer: undefined,
        customerId: "cust-1",
        orderInformation: {
          productDetails: [{ type: "SERVICE", name: "n", description: "d", category: "c", subCategory: "s", quantity: 2, price: "24500" }],
          billingInfo: { givenName: "R" },
          shippingInfo: { method: "REGULAR" },
        },
        autoConfirm: true,
        statementDescriptor: "TryoutBareng",
        expirationMode: "STRICT",
        expiryAt: new Date("2026-12-06T00:15:00.123Z"),
        saveForFutureUse: false,
        metadata: { invoiceNo: "INV001", n: 1, b: true, z: null },
        idempotencyKey: "abcdefghijklmnop1234",
      }),
      NOW,
    );
    expect(built.idempotencyKey).toBe("abcdefghijklmnop1234");
    expect(built.body).toMatchObject({
      clientReferenceId: "A_b-9",
      amount: { value: 49000, currency: "IDR" },
      mode: "API",
      paymentMethod: { type: "QR" },
      paymentMethodOptions: { qr: { expiryAt: "2026-12-06T01:00:00Z" } },
      customerId: "cust-1",
      autoConfirm: true,
      statementDescriptor: "TryoutBareng",
      expirationMode: "STRICT",
      expiryAt: "2026-12-06T00:15:00Z",
      saveForFutureUse: false,
      metadata: { invoiceNo: "INV001", n: 1, b: true, z: null },
      orderInformation: {
        productDetails: [{ type: "SERVICE", quantity: 2, price: { value: 24500, currency: "IDR" } }],
        billingInfo: { givenName: "R" },
        shippingInfo: { method: "REGULAR" },
      },
    });
    expect(built.body).not.toHaveProperty("customer");
    expect(built.body).not.toHaveProperty("idempotencyKey");
  });

  it("accepts REDIRECT-only flags and USD amounts with cents", () => {
    const built = buildCreatePaymentRequest(
      paymentInput({ currency: "USD", amount: "10.50", bypassStatusPage: true, showSavedPayment: true, orderInformation: { productDetails: [{ type: "PHYSICAL", quantity: 1, price: 10.5 }] } }),
      NOW,
    );
    expect(built.amountMinor).toBe(1050n);
    expect(built.body).toMatchObject({ amount: { value: 10.5, currency: "USD" }, bypassStatusPage: true, showSavedPayment: true });
  });

  it("accepts a card payment with an encrypted card in API mode", () => {
    const built = buildCreatePaymentRequest(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "CARD", card: { encryptedCard: "eyJ..." } } }), NOW);
    expect(built.body.paymentMethod).toEqual({ type: "CARD", card: { encryptedCard: "eyJ..." } });
  });

  it("accepts an expiryAt string in Pivot format, with or without milliseconds", () => {
    expect(buildCreatePaymentRequest(paymentInput({ expiryAt: "2026-12-06T00:00:01Z" }), NOW).body.expiryAt).toBe("2026-12-06T00:00:01Z");
    expect(buildCreatePaymentRequest(paymentInput({ expiryAt: "2026-12-06T00:00:01.999Z" }), NOW).body.expiryAt).toBe("2026-12-06T00:00:01Z");
  });

  const long = (n: number) => "x".repeat(n);
  const cases: [string, Partial<CreatePaymentInput> | Record<string, unknown>, string][] = [
    ["empty reference", { clientReferenceId: "" }, "clientReferenceId"],
    ["reference with space", { clientReferenceId: "order 1" }, "clientReferenceId"],
    ["reference with slash", { clientReferenceId: "a/b" }, "clientReferenceId"],
    ["reference too long", { clientReferenceId: long(101) }, "clientReferenceId"],
    ["reference not a string", { clientReferenceId: 123 }, "clientReferenceId"],
    ["zero amount", { amount: 0 }, "amount"],
    ["negative amount", { amount: -1 }, "amount"],
    ["fractional IDR", { amount: 100.5 }, "amount"],
    ["NaN amount", { amount: Number.NaN }, "amount"],
    ["amount as bigint", { amount: 1n }, "amount"],
    ["amount missing", { amount: undefined }, "amount"],
    ["lower-case currency", { currency: "idr" }, "currency"],
    ["bad mode", { mode: "IFRAME" }, "mode"],
    ["API without method", { mode: "API" }, "paymentMethod"],
    ["unknown method type", { mode: "API", paymentMethod: { type: "CASH" } }, "paymentMethod.type"],
    ["card data on QR", { mode: "API", paymentMethod: { type: "QR", card: { token: "t" } } }, "paymentMethod.card"],
    ["VA data on QR", { mode: "API", paymentMethod: { type: "QR", virtualAccount: {} } }, "paymentMethod.virtualAccount"],
    ["ewallet data on VA", { mode: "API", paymentMethod: { type: "VIRTUAL_ACCOUNT", ewallet: {} } }, "paymentMethod.ewallet"],
    ["raw card number", { mode: "API", paymentMethod: { type: "CARD", card: { number: "4111111111111111" } } }, "paymentMethod.card.number"],
    ["raw cvc", { mode: "API", paymentMethod: { type: "CARD", card: { cvc: "123" } } }, "paymentMethod.card.cvc"],
    ["card data in REDIRECT", { paymentMethod: { type: "CARD", card: { token: "t" } } }, "paymentMethod.card"],
    ["unknown method field", { mode: "API", paymentMethod: { type: "QR", extra: 1 } }, "paymentMethod"],
    ["bypassStatusPage in API", { mode: "API", paymentMethod: { type: "QR" }, bypassStatusPage: true }, "bypassStatusPage"],
    ["showSavedPayment in API", { mode: "API", paymentMethod: { type: "QR" }, showSavedPayment: false }, "showSavedPayment"],
    ["missing redirect", { redirectUrl: undefined }, "redirectUrl"],
    ["relative redirect", { redirectUrl: { successReturnUrl: "/ok", failureReturnUrl: "https://a.b", expirationReturnUrl: "https://a.b" } }, "redirectUrl.successReturnUrl"],
    ["javascript redirect", { redirectUrl: { successReturnUrl: "javascript:alert(1)", failureReturnUrl: "https://a.b", expirationReturnUrl: "https://a.b" } }, "redirectUrl.successReturnUrl"],
    ["redirect too long", { redirectUrl: { successReturnUrl: `https://a.b/${long(250)}`, failureReturnUrl: "https://a.b", expirationReturnUrl: "https://a.b" } }, "redirectUrl.successReturnUrl"],
    ["redirect missing field", { redirectUrl: { successReturnUrl: "https://a.b", failureReturnUrl: "https://a.b" } }, "redirectUrl.expirationReturnUrl"],
    ["customer and customerId", { customerId: "c1" }, "customerId"],
    ["customer without name", { customer: { email: "a@b.co" } }, "customer.givenName"],
    ["customer bad email", { customer: { givenName: "R", email: "not-an-email" } }, "customer.email"],
    ["customer bad phone country", { customer: { givenName: "R", phoneNumber: { countryCode: "62", number: "8123456" } } }, "customer.phoneNumber.countryCode"],
    ["customer phone with leading 0", { customer: { givenName: "R", phoneNumber: { countryCode: "+62", number: "08123456" } } }, "customer.phoneNumber.number"],
    ["empty customerId", { customer: undefined, customerId: "" }, "customerId"],
    ["no products", { orderInformation: { productDetails: [] } }, "orderInformation.productDetails"],
    ["missing order", { orderInformation: undefined }, "orderInformation"],
    ["bad product type", { orderInformation: { productDetails: [{ type: "VIRTUAL", quantity: 1, price: 1 }] } }, "orderInformation.productDetails.0.type"],
    ["zero quantity", { orderInformation: { productDetails: [{ type: "DIGITAL", quantity: 0, price: 1 }] } }, "orderInformation.productDetails.0.quantity"],
    ["infinite quantity", { orderInformation: { productDetails: [{ type: "DIGITAL", quantity: Infinity, price: 1 }] } }, "orderInformation.productDetails.0.quantity"],
    ["zero price", { orderInformation: { productDetails: [{ type: "DIGITAL", quantity: 1, price: 0 }] } }, "orderInformation.productDetails.0.price"],
    ["fractional IDR price", { orderInformation: { productDetails: [{ type: "DIGITAL", quantity: 1, price: "9.99" }] } }, "orderInformation.productDetails.0.price"],
    ["unknown product field", { orderInformation: { productDetails: [{ type: "DIGITAL", quantity: 1, price: 1, sku: "x" }] } }, "orderInformation.productDetails.0"],
    ["unknown order field", { orderInformation: { productDetails: [{ type: "DIGITAL", quantity: 1, price: 1 }], notes: "x" } }, "orderInformation"],
    ["descriptor too long", { statementDescriptor: long(21) }, "statementDescriptor"],
    ["empty descriptor", { statementDescriptor: "" }, "statementDescriptor"],
    ["bad expiration mode", { expirationMode: "LAX" }, "expirationMode"],
    ["expiry in the past", { expiryAt: "2026-12-05T23:59:59Z" }, "expiryAt"],
    ["expiry now", { expiryAt: new Date(NOW) }, "expiryAt"],
    ["invalid Date", { expiryAt: new Date("nope") }, "expiryAt"],
    ["expiry without Z", { expiryAt: "2027-01-01T00:00:00" }, "expiryAt"],
    ["expiry with offset", { expiryAt: "2027-01-01T00:00:00+07:00" }, "expiryAt"],
    ["expiry date only", { expiryAt: "2027-01-01" }, "expiryAt"],
    ["expiry impossible date", { expiryAt: "2027-02-30T00:00:00Z" }, "expiryAt"],
    ["expiry hour 24", { expiryAt: "2027-01-01T24:00:00Z" }, "expiryAt"],
    ["expiry month 13", { expiryAt: "2027-13-01T00:00:00Z" }, "expiryAt"],
    ["expiry not string", { expiryAt: 1234 }, "expiryAt"],
    ["metadata nested object", { metadata: { a: { b: 1 } } }, "metadata.a"],
    ["metadata infinite", { metadata: { a: Infinity } }, "metadata.a"],
    ["metadata empty key", { metadata: { "": "x" } }, "metadata."],
    ["metadata long value", { metadata: { a: long(1001) } }, "metadata.a"],
    ["bad idempotency key", { idempotencyKey: "short" }, "idempotencyKey"],
    ["unknown top-level field", { paymentType: "MULTIPLE" }, ""],
    ["autoConfirm not boolean", { autoConfirm: "yes" }, "autoConfirm"],
  ];
  it.each(cases)("rejects %s", (_, override, field) => {
    const issues = issuesOf(() => buildCreatePaymentRequest({ ...paymentInput(), ...override } as CreatePaymentInput, NOW));
    expect(issues.map((i) => i.field)).toContain(field);
  });

  it.each([null, undefined, "x", 5, []])("rejects non-object input %j", (input) => {
    expect(() => buildCreatePaymentRequest(input as never, NOW)).toThrow(PivotValidationError);
  });

  it("reports several problems at once with a readable message", () => {
    try {
      buildCreatePaymentRequest({ ...paymentInput(), amount: 0, clientReferenceId: "", statementDescriptor: "x".repeat(30) }, NOW);
      expect.unreachable();
    } catch (error) {
      const e = error as PivotValidationError;
      expect(e.issues.length).toBeGreaterThanOrEqual(3);
      expect(e.message).toMatch(/^Invalid input: /);
    }
  });
});

describe("formatPivotDate", () => {
  it("drops milliseconds and uses UTC", () => {
    expect(formatPivotDate(new Date("2025-12-30T23:59:00.999Z"))).toBe("2025-12-30T23:59:00Z");
    expect(formatPivotDate(new Date("2025-12-31T06:59:00+07:00"))).toBe("2025-12-30T23:59:00Z");
  });
});

describe("buildCreateRefundRequest", () => {
  const base: CreateRefundInput = { clientReferenceId: "refund-1", paymentSessionId: "sess-1", reason: "REQUESTED_BY_CUSTOMER" };

  it("builds a full refund by default", () => {
    expect(buildCreateRefundRequest(base)).toEqual({
      body: { clientReferenceId: "refund-1", paymentSessionId: "sess-1", isFullAmount: true, reason: "REQUESTED_BY_CUSTOMER", method: "AUTO" },
      idempotencyKey: undefined,
      currency: "IDR",
      amountMinor: undefined,
    });
  });

  it("builds a partial refund with a string amount and every option", () => {
    const built = buildCreateRefundRequest({
      clientReferenceId: "refund-2",
      chargeId: "charge-1",
      amount: 500,
      currency: "IDR",
      reason: "DUPLICATE",
      description: "Duplicate charge",
      method: "TRANSFER_ONLY",
      transferDestination: { channelCode: "BCA", channelInformation: { accountNumber: "17677665415", accountName: "Rina" }, description: "Refund TryoutBareng" },
      metadata: { ticket: "T-1" },
      idempotencyKey: "abcdefghijklmnop1234",
    });
    expect(built.amountMinor).toBe(500n);
    expect(built.body).toEqual({
      clientReferenceId: "refund-2",
      chargeId: "charge-1",
      isFullAmount: false,
      amount: { value: "500", currency: "IDR" },
      reason: "DUPLICATE",
      description: "Duplicate charge",
      method: "TRANSFER_ONLY",
      transferDestination: { channelCode: "BCA", channelInformation: { accountNumber: "17677665415", accountName: "Rina" }, description: "Refund TryoutBareng" },
      metadata: { ticket: "T-1" },
    });
  });

  it("formats USD refunds with two decimals", () => {
    expect(buildCreateRefundRequest({ ...base, amount: 1.5, currency: "USD" }).body.amount).toEqual({ value: "1.50", currency: "USD" });
  });

  it.each<[string, Partial<CreateRefundInput> | Record<string, unknown>, string]>([
    ["neither session nor charge", { paymentSessionId: undefined }, "paymentSessionId"],
    ["both session and charge", { chargeId: "c" }, "paymentSessionId"],
    ["bad session id", { paymentSessionId: "a b" }, "paymentSessionId"],
    ["bad reason", { reason: "BECAUSE" }, "reason"],
    ["zero amount", { amount: 0 }, "amount"],
    ["fractional IDR", { amount: "1.5" }, "amount"],
    ["currency without amount", { currency: "IDR" }, "currency"],
    ["bad currency", { amount: 1, currency: "usd" }, "currency"],
    ["description too long", { description: "x".repeat(51) }, "description"],
    ["TRANSFER_ONLY without destination", { method: "TRANSFER_ONLY" }, "transferDestination"],
    ["bad method", { method: "CASH" }, "method"],
    ["non-digit account", { transferDestination: { channelCode: "BCA", channelInformation: { accountNumber: "12-34", accountName: "R" } } }, "transferDestination.channelInformation.accountNumber"],
    ["destination description symbols", { transferDestination: { channelCode: "BCA", channelInformation: { accountNumber: "1", accountName: "R" }, description: "Refund!" } }, "transferDestination.description"],
    ["destination description too long", { transferDestination: { channelCode: "BCA", channelInformation: { accountNumber: "1", accountName: "R" }, description: "x".repeat(21) } }, "transferDestination.description"],
    ["bad reference", { clientReferenceId: "x y" }, "clientReferenceId"],
    ["unknown field", { isFullAmount: false }, ""],
    ["bad key", { idempotencyKey: "x" }, "idempotencyKey"],
  ])("rejects %s", (_, override, field) => {
    const issues = issuesOf(() => buildCreateRefundRequest({ ...base, ...override } as CreateRefundInput));
    expect(issues.map((i) => i.field)).toContain(field);
  });
});

describe("capture, confirm, simulate, ids, list", () => {
  it("builds capture requests", () => {
    expect(buildCaptureRequest({ releaseRemainingAmount: true }).body).toEqual({ releaseRemainingAmount: true });
    const partial = buildCaptureRequest({ releaseRemainingAmount: false, amount: "12000", idempotencyKey: "abcdefghijklmnop1234" });
    expect(partial).toEqual({ body: { releaseRemainingAmount: false, amount: { value: 12000, currency: "IDR" } }, idempotencyKey: "abcdefghijklmnop1234", currency: "IDR", amountMinor: 12000n });
    expect(() => buildCaptureRequest({ releaseRemainingAmount: "yes" } as never)).toThrow(PivotValidationError);
    expect(() => buildCaptureRequest({ releaseRemainingAmount: true, amount: 0 })).toThrow("amount");
    expect(() => buildCaptureRequest({ releaseRemainingAmount: true, currency: "IDR" })).toThrow("only allowed with amount");
  });

  it("builds confirm requests", () => {
    const built = buildConfirmRequest({ paymentMethod: { type: "CARD", card: { encryptedCard: "e" } }, paymentMethodOptions: { card: { captureMethod: "automatic" } } });
    expect(built.body).toEqual({ paymentMethod: { type: "CARD", card: { encryptedCard: "e" } }, paymentMethodOptions: { card: { captureMethod: "automatic" } } });
    expect(() => buildConfirmRequest({ paymentMethod: { type: "CARD", card: { number: "4" } }, paymentMethodOptions: {} })).toThrow("raw card data");
    expect(() => buildConfirmRequest({ paymentMethod: { type: "QR" } } as never)).toThrow("paymentMethodOptions");
  });

  it("builds simulate requests", () => {
    expect(buildSimulateRequest({ paymentSessionId: "s1", chargeStatus: "SUCCESS" })).toEqual({ paymentSessionId: "s1", chargeStatus: "SUCCESS" });
    expect(buildSimulateRequest({ paymentSessionId: "s1", chargeStatus: "EXPIRED", amount: 100, currency: "IDR" })).toEqual({
      paymentSessionId: "s1",
      chargeStatus: "EXPIRED",
      amount: { value: 100, currency: "IDR" },
    });
    expect(buildSimulateRequest({ paymentSessionId: "s1", chargeStatus: "SUCCESS", amount: "250" })).toEqual({
      paymentSessionId: "s1",
      chargeStatus: "SUCCESS",
      amount: { value: 250, currency: "IDR" },
    });
    expect(() => buildSimulateRequest({ paymentSessionId: "s1", chargeStatus: "FAILED" as never })).toThrow("chargeStatus");
    expect(() => buildSimulateRequest({ paymentSessionId: "s1", chargeStatus: "SUCCESS", amount: -1 })).toThrow("amount");
    expect(() => buildSimulateRequest({ paymentSessionId: "s1", chargeStatus: "SUCCESS", currency: "IDR" })).toThrow("only allowed with amount");
  });

  it.each(["a", "a97224e6-9f1d-4839-9a4c-62d334c35899", "x".repeat(255)])("accepts id %s", (id) => {
    expect(validateResourceId(id, "paymentSessionId")).toBe(id);
  });
  it.each(["", "a/b", "a b", "../x", "x".repeat(256), "%2F", 5, null, undefined])("rejects id %j", (id) => {
    expect(() => validateResourceId(id, "paymentSessionId")).toThrow(PivotValidationError);
  });

  it("validates references and cancellation reasons", () => {
    expect(validateClientReferenceId("ok-1")).toBe("ok-1");
    expect(() => validateClientReferenceId("not ok")).toThrow(PivotValidationError);
    for (const r of ["REQUESTED_BY_CUSTOMER", "DUPLICATED", "VOID_SESSION"] as const) expect(validateCancellationReason(r)).toBe(r);
    expect(() => validateCancellationReason("CHARGE_FAILED")).toThrow(PivotValidationError);
  });

  it("validates list paging", () => {
    expect(validateList(undefined)).toEqual({});
    expect(validateList({})).toEqual({});
    expect(validateList({ page: 1, perPage: 100 })).toEqual({ page: 1, perPage: 100 });
    for (const bad of [{ page: 0 }, { perPage: 0 }, { perPage: 101 }, { page: 1.5 }, { page: "1" }, { extra: 1 }]) {
      expect(() => validateList(bad as never)).toThrow(PivotValidationError);
    }
  });
});
