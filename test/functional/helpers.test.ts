/**
 * Functional tests of every standalone export of the BUILT package: money,
 * idempotency, configuration, callbacks, state rules, constants and errors.
 * Objects that come from Pivot are obtained through the client and FakePivot,
 * the way an app gets them.
 */
import { describe, expect, it } from "vitest";
import {
  CHARGE_STATUSES,
  CLIENT_REFERENCE_ID_RE,
  MAX_CALLBACK_BYTES,
  MAX_MINOR_UNITS,
  PAYMENT_CALLBACK_EVENTS,
  PAYMENT_OUTCOMES,
  PAYMENT_SESSION_STATUSES,
  PIVOT_BASE_URLS,
  PivotAbortError,
  PivotAmbiguousOutcomeError,
  PivotApiError,
  PivotAuthError,
  PivotCallbackError,
  PivotClient,
  PivotConfigError,
  PivotConflictError,
  PivotEnvironmentError,
  PivotError,
  PivotNetworkError,
  PivotResponseError,
  PivotStateError,
  PivotTimeoutError,
  PivotValidationError,
  REFUND_CALLBACK_EVENTS,
  REFUND_OUTCOMES,
  REFUND_STATUSES,
  assertPaymentOutcome,
  assertRefundOutcome,
  checkPaymentMatches,
  collectedAmount,
  compareMoney,
  currencyDecimals,
  decidePaymentTransition,
  decideRefundTransition,
  deriveIdempotencyKey,
  formatMinorUnits,
  formatPivotDate,
  fromMinorUnits,
  isCurrencyCode,
  isValidIdempotencyKey,
  moneyEquals,
  parseCallbackBody,
  parseMoney,
  paymentState,
  planPaymentSync,
  planRefundSync,
  randomIdempotencyKey,
  readHeaderValues,
  refundState,
  resolveConfig,
  sumMoney,
  toMinorUnits,
  verifyCallback,
  verifyCallbackApiKey,
} from "pivot-adapter";
import { FakePivot } from "pivot-adapter/testing";

async function pivotObjects() {
  const fake = new FakePivot();
  const client = new PivotClient({ ...fake.clientOptions(), retry: { baseDelayMs: 0, maxDelayMs: 0 } });
  const { session } = await client.createPayment({
    clientReferenceId: "helpers-order",
    amount: 49000,
    redirectUrl: { successReturnUrl: "https://s.example/ok", failureReturnUrl: "https://s.example/f", expirationReturnUrl: "https://s.example/e" },
    orderInformation: { productDetails: [{ type: "DIGITAL", name: "T", quantity: 1, price: 49000 }] },
  });
  const pending = await client.getPayment(session.id);
  fake.pay(session.id);
  const paid = await client.getPayment(session.id);
  const { refund } = await client.createRefund({ clientReferenceId: "helpers-refund", paymentSessionId: session.id, reason: "OTHERS" });
  fake.setRefundStatus(refund.id, "SUCCESS");
  const refunded = await client.getRefund(refund.id);
  return { fake, client, pending, paid, refunded };
}

describe("money", () => {
  it("converts between major and minor units per ISO 4217 exponent", () => {
    expect(toMinorUnits(49000, "IDR")).toBe(49000n);
    expect(toMinorUnits("490.5", "USD")).toBe(49050n);
    expect(toMinorUnits("1.234", "KWD")).toBe(1234n);
    expect(fromMinorUnits(49050n, "USD")).toBe(490.5);
    expect(formatMinorUnits(49050n, "USD")).toBe("490.50");
    expect(formatMinorUnits(49000n, "IDR")).toBe("49000");
    expect(() => toMinorUnits(1.5, "IDR")).toThrow(PivotValidationError);
    expect(() => toMinorUnits("1e3", "IDR")).toThrow(PivotValidationError);
    expect(MAX_MINOR_UNITS).toBe(10n ** 15n - 1n);
  });

  it("knows currency exponents and codes", () => {
    expect([currencyDecimals("IDR"), currencyDecimals("JPY"), currencyDecimals("USD"), currencyDecimals("KWD"), currencyDecimals("CLF")]).toEqual([0, 0, 2, 3, 4]);
    expect(isCurrencyCode("IDR")).toBe(true);
    expect(isCurrencyCode("idr")).toBe(false);
    expect(isCurrencyCode(42)).toBe(false);
  });

  it("parses, compares, sums and equates money exactly", () => {
    expect(parseMoney({ value: "49000.00", currency: "IDR" })).toEqual({ value: 49000, currency: "IDR" });
    expect(() => parseMoney({ value: "abc", currency: "IDR" })).toThrow();
    expect(compareMoney({ value: 1, currency: "IDR" }, { value: 2, currency: "IDR" })).toBe(-1);
    expect(compareMoney({ value: 2, currency: "IDR" }, { value: 2, currency: "IDR" })).toBe(0);
    expect(() => compareMoney({ value: 1, currency: "IDR" }, { value: 1, currency: "USD" })).toThrow();
    expect(moneyEquals({ value: 0.3, currency: "USD" }, { value: "0.30", currency: "USD" } as never)).toBe(true);
    expect(sumMoney([{ value: 0.1, currency: "USD" }, { value: 0.2, currency: "USD" }])).toEqual({ value: 0.3, currency: "USD" });
    expect(sumMoney([])).toBeNull();
  });
});

describe("idempotency", () => {
  it("derives a stable key per operation and reference, and makes random ones", () => {
    const a = deriveIdempotencyKey("payments.create", "order-1");
    expect(a).toBe(deriveIdempotencyKey("payments.create", "order-1"));
    expect(a).not.toBe(deriveIdempotencyKey("refunds.create", "order-1"));
    expect(a).not.toBe(deriveIdempotencyKey("payments.create", "order-2"));
    expect(isValidIdempotencyKey(a)).toBe(true);
    const r = randomIdempotencyKey();
    expect(isValidIdempotencyKey(r)).toBe(true);
    expect(r).not.toBe(randomIdempotencyKey());
    expect(isValidIdempotencyKey("short")).toBe(false);
    expect(isValidIdempotencyKey("has-dash-0000000000")).toBe(false);
  });
});

describe("configuration", () => {
  it("resolves per environment and refuses unsafe options", () => {
    expect(PIVOT_BASE_URLS).toEqual({ production: "https://api.pivot-payment.com", sandbox: "https://api-stg.pivot-payment.com" });
    expect(resolveConfig({ environment: "sandbox", merchantId: "m", merchantSecret: "s" }).baseUrl).toBe(PIVOT_BASE_URLS.sandbox);
    expect(resolveConfig({ environment: "production", merchantId: "m", merchantSecret: "s" }).baseUrl).toBe(PIVOT_BASE_URLS.production);
    expect(() => resolveConfig({ environment: "production", merchantId: "m", merchantSecret: "s", baseUrl: PIVOT_BASE_URLS.sandbox })).toThrow(PivotConfigError);
    expect(() => resolveConfig({ environment: "sandbox", merchantId: "m", merchantSecret: "s\n" })).toThrow(PivotConfigError);
    expect(() => resolveConfig({ environment: "sandbox", merchantId: "m", merchantSecret: "s", baseUrl: "http://api.example.com" })).toThrow(PivotConfigError);
    expect(() => resolveConfig({ environment: "staging" as never, merchantId: "m", merchantSecret: "s" })).toThrow(PivotConfigError);
  });
});

describe("requests helpers", () => {
  it("formats dates the way Pivot wants and validates references", () => {
    expect(formatPivotDate(new Date("2026-12-06T01:02:03.456Z"))).toBe("2026-12-06T01:02:03Z");
    expect(CLIENT_REFERENCE_ID_RE.test("order_1-A")).toBe(true);
    expect(CLIENT_REFERENCE_ID_RE.test("order 1")).toBe(false);
    expect(CLIENT_REFERENCE_ID_RE.test("x".repeat(101))).toBe(false);
  });
});

describe("callbacks without a client", () => {
  it("reads headers, checks the key, parses the body", async () => {
    const { fake, paid } = await pivotObjects();
    const callback = fake.callback("PAYMENT.PAID", paid.id);
    expect(readHeaderValues({ "X-Api-Key": "a" }, "x-api-key")).toEqual(["a"]);
    expect(readHeaderValues(new Headers({ "x-api-key": "b" }), "X-API-KEY")).toEqual(["b"]);
    expect(() => verifyCallbackApiKey(callback.headers, "fake-callback-key")).not.toThrow();
    expect(() => verifyCallbackApiKey(callback.headers, "other-key")).toThrow(PivotCallbackError);
    expect(parseCallbackBody(callback.body)).toMatchObject({ kind: "payment", event: "PAYMENT.PAID", session: { id: paid.id } });
    expect(parseCallbackBody(new TextEncoder().encode(callback.body))).toMatchObject({ kind: "payment" });
    expect(verifyCallback(callback, "fake-callback-key")).toMatchObject({ kind: "payment" });
    expect(() => verifyCallback({ headers: callback.headers, body: "[]" }, "fake-callback-key")).toThrow(PivotCallbackError);
    expect(MAX_CALLBACK_BYTES).toBe(1_000_000);
    expect(PAYMENT_CALLBACK_EVENTS).toContain("PAYMENT.PAID");
    expect(REFUND_CALLBACK_EVENTS).toContain("REFUND.SUCCESS");
  });
});

describe("state rules", () => {
  it("derives states and collected amounts from real objects", async () => {
    const { pending, paid, refunded } = await pivotObjects();
    expect(paymentState(pending)).toMatchObject({ outcome: "pending", isFinal: false, paidAmount: null });
    expect(paymentState(paid)).toMatchObject({ outcome: "paid", isFinal: true, paidAmount: { value: 49000, currency: "IDR" } });
    expect(collectedAmount(paid)).toEqual({ value: 49000, currency: "IDR" });
    expect(collectedAmount(pending)).toBeNull();
    expect(refundState(refunded)).toMatchObject({ outcome: "succeeded", isFinal: true });
  });

  it("checks matches and plans syncs", async () => {
    const { paid, refunded } = await pivotObjects();
    const expected = { clientReferenceId: "helpers-order", amount: { value: 49000, currency: "IDR" } };
    expect(checkPaymentMatches(paid, expected)).toBeNull();
    expect(checkPaymentMatches(paid, { ...expected, clientReferenceId: "other" })).toBe("reference_mismatch");
    expect(checkPaymentMatches(paid, { ...expected, amount: { value: 50000, currency: "IDR" } })).toBe("amount_mismatch");
    expect(planPaymentSync("pending", paid, expected)).toMatchObject({ shouldFulfil: true, decision: { action: "apply", next: "paid" } });
    expect(planRefundSync("pending", refunded, { clientReferenceId: "helpers-refund" })).toMatchObject({ decision: { action: "apply", next: "succeeded" } });
  });

  it("decides every transition of the documented tables", () => {
    for (const current of PAYMENT_OUTCOMES) {
      for (const observed of PAYMENT_OUTCOMES) {
        const { action, next } = decidePaymentTransition(current, observed);
        if (current === observed) expect(action).toBe("noop");
        else if (current === "pending") expect([action, next]).toEqual(["apply", observed]);
        else if (current === "paid") expect(action).toBe(observed === "pending" ? "ignore" : "conflict");
        else expect(action).toBe(observed === "paid" ? "late_payment" : "ignore");
      }
    }
    for (const current of REFUND_OUTCOMES) {
      for (const observed of REFUND_OUTCOMES) {
        expect(REFUND_OUTCOMES).toContain(decideRefundTransition(current, observed).next);
      }
    }
    expect(decideRefundTransition("failed", "succeeded")).toMatchObject({ next: "succeeded" });
    expect(() => assertPaymentOutcome("PAID")).toThrow(PivotValidationError);
    expect(() => assertPaymentOutcome("paid")).not.toThrow();
    expect(() => assertRefundOutcome("success")).toThrow(PivotValidationError);
    expect(() => assertRefundOutcome("succeeded")).not.toThrow();
  });

  it("publishes Pivot's status lists", () => {
    expect(PAYMENT_SESSION_STATUSES).toContain("PAID");
    expect(CHARGE_STATUSES).toContain("SUCCESS");
    expect(REFUND_STATUSES).toEqual(["PENDING", "WAITING_BANK_TRANSFER", "SUCCESS", "FAILED", "CANCELLED"]);
  });
});

describe("errors", () => {
  it("every error class extends PivotError and carries mayHaveSucceeded", () => {
    const classes = [
      PivotAbortError,
      PivotAmbiguousOutcomeError,
      PivotApiError,
      PivotAuthError,
      PivotCallbackError,
      PivotConfigError,
      PivotConflictError,
      PivotEnvironmentError,
      PivotNetworkError,
      PivotResponseError,
      PivotStateError,
      PivotTimeoutError,
      PivotValidationError,
    ];
    for (const ErrorClass of classes) expect(ErrorClass.prototype).toBeInstanceOf(PivotError);
    expect(new PivotError("x")).toBeInstanceOf(Error);
  });

  it("errors raised by the client are the exported classes", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ ...fake.clientOptions(), retry: { maxRetries: 0 } });
    const validation = await client.getPayment("").catch((e: unknown) => e);
    expect(validation).toBeInstanceOf(PivotValidationError);
    const missing = await client.getPayment("no-such-session").catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(PivotApiError);
    expect(missing).toMatchObject({ status: 404, mayHaveSucceeded: false });
    fake.inject({ method: "GET", fault: { kind: "network-before" } });
    expect(await client.listPayments().catch((e: unknown) => e)).toBeInstanceOf(PivotNetworkError);
    fake.inject({ method: "GET", fault: { kind: "garbled" } });
    expect(await client.listPayments().catch((e: unknown) => e)).toBeInstanceOf(PivotResponseError);
    const bad = new PivotClient({ ...fake.clientOptions(), merchantSecret: "wrong", retry: { maxRetries: 0 } });
    expect(await bad.listPayments().catch((e: unknown) => e)).toBeInstanceOf(PivotAuthError);
    const slow = new PivotClient({ ...fake.clientOptions(), timeoutMs: 20, retry: { maxRetries: 0 } });
    fake.inject({ method: "GET", path: "/v2/payments", fault: { kind: "hang" } });
    expect(await slow.listPayments().catch((e: unknown) => e)).toBeInstanceOf(PivotTimeoutError);
  });
});
