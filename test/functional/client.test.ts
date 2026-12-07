/**
 * Functional tests of every PivotClient method, through the BUILT package
 * (dist/, imported as "pivot-adapter"), against the in-memory FakePivot.
 * Each test is a scenario an app runs, checked from the outside only.
 */
import { describe, expect, it } from "vitest";
import {
  PivotAmbiguousOutcomeError,
  PivotApiError,
  PivotClient,
  PivotConflictError,
  PivotEnvironmentError,
  PivotStateError,
  PivotValidationError,
  randomIdempotencyKey,
  type CreatePaymentInput,
} from "pivot-adapter";
import { FakePivot } from "pivot-adapter/testing";

let n = 0;
const ref = (prefix = "fn") => `${prefix}-${++n}-${Math.random().toString(36).slice(2, 8)}`;

function setup(options: { maxRetries?: number; fake?: FakePivot } = {}) {
  const fake = options.fake ?? new FakePivot();
  const client = new PivotClient({ ...fake.clientOptions(), retry: { maxRetries: options.maxRetries ?? 3, baseDelayMs: 0, maxDelayMs: 0 } });
  return { fake, client };
}

function payment(overrides: Partial<CreatePaymentInput> = {}): CreatePaymentInput {
  return {
    clientReferenceId: ref("order"),
    amount: 49000,
    redirectUrl: {
      successReturnUrl: "https://shop.example/ok",
      failureReturnUrl: "https://shop.example/fail",
      expirationReturnUrl: "https://shop.example/expired",
    },
    customer: { givenName: "Rina", email: "rina@example.com" },
    orderInformation: { productDetails: [{ type: "DIGITAL", name: "Tryout", quantity: 1, price: 49000 }] },
    ...overrides,
  };
}

describe("client construction", () => {
  it("exposes its environment and refuses a missing one", () => {
    const { client } = setup();
    expect(client.environment).toBe("sandbox");
    expect(() => new PivotClient({ merchantId: "m", merchantSecret: "s" } as never)).toThrow();
  });
});

describe("payments: REDIRECT checkout", () => {
  it("createPayment → getPayment → findPaymentByClientReferenceId → getPaymentState", async () => {
    const { client } = setup();
    const input = payment();
    const { session, recovered } = await client.createPayment(input);
    expect(recovered).toBe(false);
    expect(session).toMatchObject({ clientReferenceId: input.clientReferenceId, status: "REQUIRE_PAYMENT_METHOD", amount: { value: 49000, currency: "IDR" } });
    expect(session.paymentUrl).toEqual(expect.any(String));

    expect((await client.getPayment(session.id)).id).toBe(session.id);
    expect((await client.findPaymentByClientReferenceId(input.clientReferenceId))?.id).toBe(session.id);
    expect(await client.findPaymentByClientReferenceId(ref("missing"))).toBeNull();
    expect(await client.getPaymentState(session.id)).toMatchObject({ outcome: "pending", isFinal: false, paidAmount: null, session: { id: session.id } });
  });

  it("createPayment is safe to repeat: one session per reference", async () => {
    const { client, fake } = setup();
    const input = payment();
    const first = await client.createPayment(input);
    const second = await client.createPayment(input);
    expect(second.session.id).toBe(first.session.id);
    expect(fake.sessions.size).toBe(1);
  });

  it("createPayment recovers a lost response by lookup", async () => {
    const { client, fake } = setup({ maxRetries: 0 });
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    const { session, recovered } = await client.createPayment(payment());
    expect(recovered).toBe(true);
    expect(fake.sessions.size).toBe(1);
    expect(fake.sessions.has(session.id)).toBe(true);
  });

  it("createPayment refuses invalid input before sending anything", async () => {
    const { client, fake } = setup();
    await expect(client.createPayment(payment({ amount: -1 }))).rejects.toBeInstanceOf(PivotValidationError);
    await expect(client.createPayment(payment({ amount: 1.5 }))).rejects.toBeInstanceOf(PivotValidationError);
    await expect(client.createPayment(payment({ clientReferenceId: "has space" }))).rejects.toBeInstanceOf(PivotValidationError);
    expect(fake.requests.filter((r) => r.path === "/v2/payments")).toHaveLength(0);
  });

  it("the same reference with another amount is a conflict, never someone else's session", async () => {
    const { client } = setup();
    const input = payment();
    await client.createPayment(input);
    await expect(client.createPayment({ ...input, amount: 50000, orderInformation: { productDetails: [{ type: "DIGITAL", name: "T", quantity: 1, price: 50000 }] } })).rejects.toBeInstanceOf(
      PivotConflictError,
    );
  });

  it("listPayments pages through sessions", async () => {
    const { client } = setup();
    for (let i = 0; i < 3; i++) await client.createPayment(payment());
    const page = await client.listPayments({ page: 1, perPage: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.pagination).toMatchObject({ page: 1, perPage: 2, totalItems: 3 });
    const rest = await client.listPayments({ page: 2, perPage: 2 });
    expect(rest.items).toHaveLength(1);
    expect((await client.listPayments()).items).toHaveLength(3);
  });

  it("paid → getPaymentState reports the collected amount, findChargesByClientReferenceId finds the charge", async () => {
    const { client, fake } = setup();
    const input = payment();
    const { session } = await client.createPayment(input);
    fake.pay(session.id);
    expect(await client.getPaymentState(session.id)).toMatchObject({ outcome: "paid", isFinal: true, paidAmount: { value: 49000, currency: "IDR" } });
    const charges = await client.findChargesByClientReferenceId(input.clientReferenceId);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ paymentSessionId: session.id, status: "SUCCESS" });
  });

  it("expired and failed sessions map to their outcomes", async () => {
    const { client, fake } = setup();
    const a = (await client.createPayment(payment())).session;
    const b = (await client.createPayment(payment())).session;
    fake.expire(a.id);
    fake.fail(b.id);
    expect((await client.getPaymentState(a.id)).outcome).toBe("expired");
    expect((await client.getPaymentState(b.id)).outcome).toBe("failed");
  });
});

describe("payments: syncPayment", () => {
  it("plans apply + fulfil for a paid session, noop once stored", async () => {
    const { client, fake } = setup();
    const input = payment();
    const { session } = await client.createPayment(input);
    fake.pay(session.id);
    const record = { clientReferenceId: input.clientReferenceId, paymentSessionId: session.id, current: "pending" as const, amount: 49000 };
    const { plan } = await client.syncPayment(record);
    expect(plan).toMatchObject({ shouldFulfil: true, needsAttention: false, mismatch: null, decision: { action: "apply", next: "paid" } });
    const again = await client.syncPayment({ ...record, current: "paid" });
    expect(again.plan).toMatchObject({ shouldFulfil: false, decision: { action: "noop" } });
  });

  it("finds the session by reference when the id was never saved, and reports a never-created one", async () => {
    const { client } = setup();
    const input = payment();
    const { session } = await client.createPayment(input);
    expect((await client.syncPayment({ clientReferenceId: input.clientReferenceId, current: "pending", amount: 49000 })).session?.id).toBe(session.id);
    expect(await client.syncPayment({ clientReferenceId: ref("never"), current: "pending", amount: 49000 })).toEqual({ session: null, plan: null });
  });

  it("underpayment is flagged and never fulfilled", async () => {
    const { client, fake } = setup();
    const input = payment();
    const { session } = await client.createPayment(input);
    fake.pay(session.id, 1000);
    const { plan } = await client.syncPayment({ clientReferenceId: input.clientReferenceId, current: "pending", amount: 49000 });
    expect(plan).toMatchObject({ shouldFulfil: false, needsAttention: true, mismatch: "underpaid" });
  });

  it("a late payment on an expired order is stored as paid and flagged", async () => {
    const { client, fake } = setup();
    const input = payment();
    const { session } = await client.createPayment(input);
    fake.pay(session.id);
    const { plan } = await client.syncPayment({ clientReferenceId: input.clientReferenceId, current: "expired", amount: 49000 });
    expect(plan).toMatchObject({ shouldFulfil: true, needsAttention: true, decision: { action: "late_payment", next: "paid" } });
  });
});

describe("payments: API mode, confirm, capture, cancel", () => {
  it("confirmPayment moves a session created with autoConfirm false to REQUIRE_ACTION", async () => {
    const { client } = setup();
    const { session } = await client.createPayment(payment({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    expect(session.status).toBe("REQUIRE_CONFIRMATION");
    const confirmed = await client.confirmPayment(session.id, { paymentMethod: { type: "QR" }, paymentMethodOptions: {} });
    expect(confirmed.status).toBe("REQUIRE_ACTION");
  });

  it("confirmPayment on a paid session with another method can never happen", async () => {
    const { client, fake } = setup({ maxRetries: 0 });
    const { session } = await client.createPayment(payment({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    await client.confirmPayment(session.id, { paymentMethod: { type: "QR" }, paymentMethodOptions: {} });
    fake.pay(session.id);
    await expect(client.confirmPayment(session.id, { paymentMethod: { type: "EWALLET" }, paymentMethodOptions: {} })).rejects.toBeInstanceOf(PivotStateError);
  });

  it("capturePayment: full capture with a derived key, partial captures need their own keys", async () => {
    const { client } = setup();
    const { session } = await client.createPayment(payment());
    expect(await client.capturePayment(session.id, { releaseRemainingAmount: true })).toMatchObject({ paymentSessionId: session.id });
    await expect(client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 1000 })).rejects.toBeInstanceOf(PivotValidationError);
    const partial = await client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 1000, idempotencyKey: randomIdempotencyKey() });
    expect(partial.amount).toEqual({ value: 1000, currency: "IDR" });
  });

  it("cancelPayment cancels an unpaid session, is safe to repeat, and refuses a paid one", async () => {
    const { client, fake } = setup({ maxRetries: 0 });
    const { session } = await client.createPayment(payment());
    expect((await client.cancelPayment(session.id, "REQUESTED_BY_CUSTOMER")).status).toBe("CANCELLED");
    expect((await client.cancelPayment(session.id, "REQUESTED_BY_CUSTOMER")).status).toBe("CANCELLED");
    expect((await client.getPaymentState(session.id)).outcome).toBe("cancelled");

    const paid = (await client.createPayment(payment())).session;
    fake.pay(paid.id);
    await expect(client.cancelPayment(paid.id, "VOID_SESSION")).rejects.toBeInstanceOf(PivotStateError);
  });
});

describe("payments: simulatePayment", () => {
  it("completes or expires a sandbox payment", async () => {
    const { client } = setup();
    const a = (await client.createPayment(payment())).session;
    const b = (await client.createPayment(payment())).session;
    expect(await client.simulatePayment({ paymentSessionId: a.id, chargeStatus: "SUCCESS" })).toBe(true);
    expect(await client.simulatePayment({ paymentSessionId: b.id, chargeStatus: "EXPIRED" })).toBe(true);
    expect((await client.getPaymentState(a.id)).outcome).toBe("paid");
    expect((await client.getPaymentState(b.id)).outcome).toBe("expired");
  });

  it("is refused in production without sending anything", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ environment: "production", merchantId: "m", merchantSecret: "s", fetch: fake.fetch });
    await expect(client.simulatePayment({ paymentSessionId: "s", chargeStatus: "SUCCESS" })).rejects.toBeInstanceOf(PivotEnvironmentError);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("refunds", () => {
  async function paid(client: PivotClient, fake: FakePivot) {
    const { session } = await client.createPayment(payment());
    fake.pay(session.id);
    return session;
  }

  it("createRefund (full) → getRefund → findRefundByClientReferenceId → listRefunds", async () => {
    const { client, fake } = setup();
    const session = await paid(client, fake);
    const reference = ref("refund");
    const { refund, recovered } = await client.createRefund({ clientReferenceId: reference, paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" });
    expect(recovered).toBe(false);
    expect(refund).toMatchObject({ clientReferenceId: reference, paymentSessionId: session.id, status: "PENDING", amount: { value: 49000, currency: "IDR" } });
    expect((await client.getRefund(refund.id)).id).toBe(refund.id);
    expect((await client.findRefundByClientReferenceId(reference))?.id).toBe(refund.id);
    expect(await client.findRefundByClientReferenceId(ref("none"))).toBeNull();
    const page = await client.listRefunds({ page: 1, perPage: 10 });
    expect(page.items.map((r) => r.id)).toContain(refund.id);
    expect((await client.listRefunds()).items.length).toBeGreaterThan(0);
  });

  it("createRefund (partial, by chargeId) refunds the amount asked for", async () => {
    const { client, fake } = setup();
    const session = await paid(client, fake);
    const [charge] = await client.findChargesByClientReferenceId(session.clientReferenceId);
    const { refund } = await client.createRefund({ clientReferenceId: ref("refund"), chargeId: charge!.id, amount: 500, reason: "DUPLICATE" });
    expect(refund.amount).toEqual({ value: 500, currency: "IDR" });
  });

  it("never refunds twice for one reference: repeat, fresh key, lost response", async () => {
    const fake = new FakePivot({ uniqueRefundReferences: false });
    const { client } = setup({ fake, maxRetries: 0 });
    const session = await paid(client, fake);
    const input = { clientReferenceId: ref("refund"), paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" as const };
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-after" } });
    const first = await client.createRefund(input);
    expect(first.recovered).toBe(true);
    expect((await client.createRefund(input)).refund.id).toBe(first.refund.id);
    expect((await client.createRefund({ ...input, idempotencyKey: randomIdempotencyKey() })).refund.id).toBe(first.refund.id);
    expect(fake.refunds.size).toBe(1);
  });

  it("a refund refused while unpaid is a definite failure", async () => {
    const { client } = setup();
    const { session } = await client.createPayment(payment());
    const error = await client.createRefund({ clientReferenceId: ref("refund"), paymentSessionId: session.id, reason: "OTHERS" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotApiError);
    expect(error).toMatchObject({ status: 422, mayHaveSucceeded: false });
  });

  it("ambiguous when the create and its lookup both fail; resolved on the next call", async () => {
    const { client, fake } = setup({ maxRetries: 0 });
    const session = await paid(client, fake);
    const input = { clientReferenceId: ref("refund"), paymentSessionId: session.id, reason: "OTHERS" as const };
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-after" } });
    // The first GET (lookup before create) passes; the second (after the lost response) fails.
    let gets = 0;
    const wrapped = new PivotClient({
      ...fake.clientOptions(),
      retry: { maxRetries: 0 },
      fetch: async (url, init) => {
        if ((init.method ?? "GET") === "GET" && new URL(url).pathname === "/v1/refunds" && ++gets === 2) throw new TypeError("fetch failed");
        return fake.fetch(url, init);
      },
    });
    await expect(wrapped.createRefund(input)).rejects.toBeInstanceOf(PivotAmbiguousOutcomeError);
    const resolved = await client.createRefund(input);
    expect(resolved.recovered).toBe(true);
    expect(fake.refunds.size).toBe(1);
  });

  it("syncRefund follows the refund to success, and to failure", async () => {
    const { client, fake } = setup();
    const session = await paid(client, fake);
    const ok = (await client.createRefund({ clientReferenceId: ref("refund"), paymentSessionId: session.id, reason: "OTHERS", amount: 100 })).refund;
    const bad = (await client.createRefund({ clientReferenceId: ref("refund"), paymentSessionId: session.id, reason: "OTHERS", amount: 200 })).refund;
    fake.setRefundStatus(ok.id, "SUCCESS");
    fake.setRefundStatus(bad.id, "FAILED");
    expect((await client.syncRefund({ refundId: ok.id, clientReferenceId: ok.clientReferenceId, current: "pending" })).plan).toMatchObject({
      decision: { action: "apply", next: "succeeded" },
      needsAttention: false,
    });
    expect((await client.syncRefund({ clientReferenceId: bad.clientReferenceId, current: "pending" })).plan?.decision.next).toBe("failed");
    expect(await client.syncRefund({ clientReferenceId: ref("never"), current: "pending" })).toEqual({ refund: null, plan: null });
  });
});

describe("callbacks", () => {
  it("verifyCallback checks the key and parses without calling the API", async () => {
    const { client, fake } = setup();
    const { session } = await client.createPayment(payment());
    const before = fake.requests.length;
    const verified = client.verifyCallback(fake.callback("PAYMENT.PAID", session.id));
    expect(verified).toMatchObject({ kind: "payment", event: "PAYMENT.PAID", session: { id: session.id } });
    expect(fake.requests.length).toBe(before);
  });

  it("handleCallback re-fetches the session, so a forged body cannot mark it paid", async () => {
    const { client, fake } = setup();
    const { session } = await client.createPayment(payment());
    const forged = fake.callback("PAYMENT.PAID", session.id);
    const body = JSON.parse(forged.body) as { data: Record<string, unknown> };
    body.data.status = "PAID";
    const event = await client.handleCallback({ headers: forged.headers, body: JSON.stringify(body) });
    expect(event).toMatchObject({ kind: "payment", state: { outcome: "pending" } });
  });

  it("handleCallback confirms refund events and acknowledges unknown ones", async () => {
    const { client, fake } = setup();
    const { session } = await client.createPayment(payment());
    fake.pay(session.id);
    const { refund } = await client.createRefund({ clientReferenceId: ref("refund"), paymentSessionId: session.id, reason: "OTHERS" });
    fake.setRefundStatus(refund.id, "SUCCESS");
    expect(await client.handleCallback(fake.callback("REFUND.SUCCESS", refund.id))).toMatchObject({ kind: "refund", state: { outcome: "succeeded" } });
    expect(await client.handleCallback(fake.callback("SOMETHING.NEW", session.id))).toMatchObject({ kind: "unknown", event: "SOMETHING.NEW" });
  });

  it("rejects a wrong key, a missing key, a bad body", async () => {
    const { client, fake } = setup();
    const { session } = await client.createPayment(payment());
    const good = fake.callback("PAYMENT.PAID", session.id);
    await expect(client.handleCallback({ ...good, headers: { ...good.headers, "x-api-key": "wrong" } })).rejects.toMatchObject({ httpStatus: 401 });
    await expect(client.handleCallback({ headers: {}, body: good.body })).rejects.toMatchObject({ httpStatus: 401 });
    await expect(client.handleCallback({ headers: good.headers, body: "{not json" })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(client.handleCallback({ headers: good.headers, body: "x".repeat(1_000_001) })).rejects.toMatchObject({ httpStatus: 413 });
  });
});

describe("cancellation by the caller", () => {
  it("every call takes a signal; an aborted call rejects", async () => {
    const { client } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(client.listPayments(undefined, { signal: controller.signal })).rejects.toThrow(/abort/i);
  });
});
