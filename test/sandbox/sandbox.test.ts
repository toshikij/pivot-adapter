/**
 * Functional tests against the REAL Pivot sandbox (https://api-stg.pivot-payment.com),
 * through the built package. Skipped unless both variables are set:
 *
 *   PIVOT_SANDBOX_MERCHANT_ID=... PIVOT_SANDBOX_MERCHANT_SECRET=... npm run test:sandbox
 *
 * Every test creates its own sessions with unique references, so runs never
 * collide. Callbacks are synthesised locally with a local key: handleCallback
 * still re-fetches the session from the real API, which is what is tested.
 */
import { describe, expect, it } from "vitest";
import {
  PivotApiError,
  PivotAuthError,
  PivotClient,
  PivotValidationError,
  type CreatePaymentInput,
  type PaymentOutcome,
  type PaymentRecord,
  type PaymentSync,
} from "pivot-adapter";

const merchantId = process.env.PIVOT_SANDBOX_MERCHANT_ID;
const merchantSecret = process.env.PIVOT_SANDBOX_MERCHANT_SECRET;
const enabled = Boolean(merchantId && merchantSecret);
const LOCAL_CALLBACK_KEY = "sandbox-local-callback-key";

const client = enabled
  ? new PivotClient({ environment: "sandbox", merchantId: merchantId!, merchantSecret: merchantSecret!, callbackApiKey: LOCAL_CALLBACK_KEY })
  : (undefined as never);

const run = `pa${Date.now().toString(36)}`;
let seq = 0;
const ref = (kind: string) => `${run}-${kind}-${++seq}`;

function redirectPayment(amount = 10_000): CreatePaymentInput {
  return {
    clientReferenceId: ref("pay"),
    amount,
    redirectUrl: {
      successReturnUrl: "https://example.com/success",
      failureReturnUrl: "https://example.com/failure",
      expirationReturnUrl: "https://example.com/expired",
    },
    customer: { givenName: "Sandbox", email: "sandbox@example.com" },
    orderInformation: { productDetails: [{ type: "DIGITAL", name: "Sandbox item", quantity: 1, price: amount }] },
  };
}

const callbackFor = (event: string, data: unknown) => ({
  headers: { "content-type": "application/json", "x-api-key": LOCAL_CALLBACK_KEY },
  body: JSON.stringify({ event, data }),
});

describe.skipIf(!enabled)("Pivot sandbox: payment session lifecycle", () => {
  const input = redirectPayment();
  let sessionId = "";

  it("createPayment creates a REDIRECT session with a payment URL", async () => {
    const { session, recovered } = await client.createPayment(input);
    expect(recovered).toBe(false);
    expect(session).toMatchObject({ clientReferenceId: input.clientReferenceId, amount: { value: 10_000, currency: "IDR" } });
    expect(session.paymentUrl).toEqual(expect.stringMatching(/^https:\/\//));
    sessionId = session.id;
  });

  it("createPayment repeated returns the same session", async () => {
    expect((await client.createPayment(input)).session.id).toBe(sessionId);
  });

  it("getPayment, findPaymentByClientReferenceId, listPayments, getPaymentState read it back", async () => {
    expect((await client.getPayment(sessionId)).id).toBe(sessionId);
    expect((await client.findPaymentByClientReferenceId(input.clientReferenceId))?.id).toBe(sessionId);
    expect(await client.findPaymentByClientReferenceId(ref("missing"))).toBeNull();
    const page = await client.listPayments({ page: 1, perPage: 10 });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.pagination.totalItems).toBeGreaterThanOrEqual(page.items.length);
    expect(await client.getPaymentState(sessionId)).toMatchObject({ outcome: "pending", isFinal: false, paidAmount: null });
  });

  it("syncPayment plans no change while pending", async () => {
    const { plan } = await client.syncPayment({ paymentSessionId: sessionId, clientReferenceId: input.clientReferenceId, current: "pending", amount: 10_000 });
    expect(plan).toMatchObject({ shouldFulfil: false, needsAttention: false, decision: { action: "noop" } });
  });

  it("handleCallback re-fetches the real session, whatever the body claims", async () => {
    const session = await client.getPayment(sessionId);
    const event = await client.handleCallback(callbackFor("PAYMENT.PAID", { ...session, status: "PAID" }));
    expect(event).toMatchObject({ kind: "payment", session: { id: sessionId }, state: { outcome: "pending" } });
  });

  it("cancelPayment cancels it, and is safe to repeat", async () => {
    expect((await client.cancelPayment(sessionId, "REQUESTED_BY_CUSTOMER")).status).toBe("CANCELLED");
    expect((await client.cancelPayment(sessionId, "REQUESTED_BY_CUSTOMER")).status).toBe("CANCELLED");
    expect((await client.getPaymentState(sessionId)).outcome).toBe("cancelled");
  });
});

describe.skipIf(!enabled)("Pivot sandbox: simulated payment, sync and refunds", () => {
  const input = redirectPayment(25_000);
  let sessionId = "";
  let refundId = "";
  const refundRef = ref("refund");

  it("simulatePayment SUCCESS makes the session paid, with a successful charge", async () => {
    sessionId = (await client.createPayment(input)).session.id;
    expect(await client.simulatePayment({ paymentSessionId: sessionId, chargeStatus: "SUCCESS" })).toBe(true);
    const state = await client.getPaymentState(sessionId);
    expect(state).toMatchObject({ outcome: "paid", isFinal: true, paidAmount: { value: 25_000, currency: "IDR" } });
    const charges = await client.findChargesByClientReferenceId(input.clientReferenceId);
    expect(charges.some((c) => c.paymentSessionId === sessionId && c.status === "SUCCESS")).toBe(true);
  });

  it("syncPayment plans apply + fulfil exactly once", async () => {
    const record = { paymentSessionId: sessionId, clientReferenceId: input.clientReferenceId, amount: 25_000 };
    expect((await client.syncPayment({ ...record, current: "pending" })).plan).toMatchObject({ shouldFulfil: true, mismatch: null, decision: { action: "apply", next: "paid" } });
    expect((await client.syncPayment({ ...record, current: "paid" })).plan).toMatchObject({ shouldFulfil: false, decision: { action: "noop" } });
  });

  it("createRefund refunds part of it; repeating it never refunds twice", async (ctx) => {
    let created;
    try {
      created = await client.createRefund({ clientReferenceId: refundRef, paymentSessionId: sessionId, amount: 5_000, reason: "REQUESTED_BY_CUSTOMER" });
    } catch (error) {
      // The sandbox may refuse refunds on a just-simulated payment (not settled yet).
      if (error instanceof PivotApiError && !error.mayHaveSucceeded) ctx.skip();
      throw error;
    }
    expect(created.refund).toMatchObject({ clientReferenceId: refundRef, amount: { value: 5_000, currency: "IDR" } });
    refundId = created.refund.id;
    const again = await client.createRefund({ clientReferenceId: refundRef, paymentSessionId: sessionId, amount: 5_000, reason: "REQUESTED_BY_CUSTOMER" });
    expect(again).toMatchObject({ recovered: true, refund: { id: refundId } });
  });

  it("getRefund, findRefundByClientReferenceId, listRefunds, syncRefund read it back", async (ctx) => {
    if (!refundId) ctx.skip();
    expect((await client.getRefund(refundId)).id).toBe(refundId);
    expect((await client.findRefundByClientReferenceId(refundRef))?.id).toBe(refundId);
    expect((await client.listRefunds({ page: 1, perPage: 10 })).items.length).toBeGreaterThan(0);
    const { plan } = await client.syncRefund({ refundId, clientReferenceId: refundRef, current: "pending" });
    expect(["noop", "apply"]).toContain(plan?.decision.action);
  });

  it("handleCallback confirms a refund event from the real API", async (ctx) => {
    if (!refundId) ctx.skip();
    const refund = await client.getRefund(refundId);
    expect(await client.handleCallback(callbackFor("REFUND.PENDING", refund))).toMatchObject({ kind: "refund", refund: { id: refundId } });
  });
});

describe.skipIf(!enabled)("Pivot sandbox: expiry, API mode and reconciliation", () => {
  it("simulatePayment EXPIRED makes the session expired", async () => {
    const { session } = await client.createPayment(redirectPayment());
    expect(await client.simulatePayment({ paymentSessionId: session.id, chargeStatus: "EXPIRED" })).toBe(true);
    expect((await client.getPaymentState(session.id)).outcome).toBe("expired");
  });

  it("API mode: confirmPayment with QR moves the session on", async () => {
    const { session } = await client.createPayment({ ...redirectPayment(), mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } });
    expect(session.status).toBe("REQUIRE_CONFIRMATION");
    const confirmed = await client.confirmPayment(session.id, { paymentMethod: { type: "QR" }, paymentMethodOptions: {} });
    expect(["REQUIRE_ACTION", "PROCESSING", "PAID"]).toContain(confirmed.status);
    await client.cancelPayment(session.id, "VOID_SESSION").catch(() => undefined);
  });

  it("reconcilePayments records every outcome with webhooks lost", async () => {
    const paid = redirectPayment();
    const expired = redirectPayment();
    const pending = redirectPayment();
    const sessions = new Map<string, string>();
    for (const p of [paid, expired, pending]) sessions.set(p.clientReferenceId, (await client.createPayment(p)).session.id);
    await client.simulatePayment({ paymentSessionId: sessions.get(paid.clientReferenceId)!, chargeStatus: "SUCCESS" });
    await client.simulatePayment({ paymentSessionId: sessions.get(expired.clientReferenceId)!, chargeStatus: "EXPIRED" });

    const rows = new Map<string, PaymentOutcome>([paid, expired, pending].map((p) => [p.clientReferenceId, "pending"]));
    const fulfilled: string[] = [];
    const apply = async (record: PaymentRecord, { plan }: PaymentSync) => {
      if (rows.get(record.clientReferenceId) !== record.current) return false;
      rows.set(record.clientReferenceId, plan.decision.next);
      if (plan.shouldFulfil) fulfilled.push(record.clientReferenceId);
      return true;
    };
    const report = await client.reconcilePayments({
      payments: [paid, expired, pending].map((p) => ({ clientReferenceId: p.clientReferenceId, current: rows.get(p.clientReferenceId)!, amount: 10_000 })),
      apply,
    });
    expect(report).toMatchObject({ checked: 3, changed: 2, unchanged: 1, failed: [], stopped: "completed" });
    expect(rows.get(paid.clientReferenceId)).toBe("paid");
    expect(rows.get(expired.clientReferenceId)).toBe("expired");
    expect(fulfilled).toEqual([paid.clientReferenceId]);

    const refunds = await client.reconcileRefunds({ refunds: [], apply: async () => true });
    expect(refunds).toMatchObject({ checked: 0, stopped: "completed" });
  });
});

describe.skipIf(!enabled)("Pivot sandbox: errors", () => {
  it("an unknown session is a definite 404", async () => {
    const error = await client.getPayment("00000000-0000-0000-0000-000000000000").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotApiError);
    expect(error).toMatchObject({ mayHaveSucceeded: false });
  });

  it("wrong credentials are an auth error", async () => {
    const bad = new PivotClient({ environment: "sandbox", merchantId: merchantId!, merchantSecret: "wrong-secret", retry: { maxRetries: 0 } });
    await expect(bad.listPayments()).rejects.toBeInstanceOf(PivotAuthError);
  });

  it("invalid input never reaches Pivot", async () => {
    await expect(client.createPayment({ ...redirectPayment(), amount: 0 })).rejects.toBeInstanceOf(PivotValidationError);
  });
});
