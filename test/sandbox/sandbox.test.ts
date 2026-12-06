import { describe, expect, it } from "vitest";
import { PivotClient } from "../../src/index.js";

/**
 * Runs against the real Pivot sandbox. Skipped unless both variables are set:
 *   PIVOT_SANDBOX_MERCHANT_ID=... PIVOT_SANDBOX_MERCHANT_SECRET=... npm run test:sandbox
 */
const merchantId = process.env.PIVOT_SANDBOX_MERCHANT_ID;
const merchantSecret = process.env.PIVOT_SANDBOX_MERCHANT_SECRET;
const enabled = Boolean(merchantId && merchantSecret);

describe.skipIf(!enabled)("Pivot sandbox", () => {
  const client = enabled ? new PivotClient({ environment: "sandbox", merchantId: merchantId!, merchantSecret: merchantSecret! }) : (undefined as never);
  const ref = `pa-sandbox-${Date.now()}`;
  const input = {
    clientReferenceId: ref,
    amount: 10_000,
    redirectUrl: {
      successReturnUrl: "https://example.com/success",
      failureReturnUrl: "https://example.com/failure",
      expirationReturnUrl: "https://example.com/expired",
    },
    customer: { givenName: "Sandbox", email: "sandbox@example.com" },
    orderInformation: { productDetails: [{ type: "DIGITAL" as const, name: "Sandbox item", quantity: 1, price: 10_000 }] },
  };
  let sessionId = "";

  it("creates a redirect payment session", async () => {
    const { session, recovered } = await client.createPayment(input);
    expect(recovered).toBe(false);
    expect(session.clientReferenceId).toBe(ref);
    expect(session.amount).toEqual({ value: 10_000, currency: "IDR" });
    expect(typeof session.paymentUrl).toBe("string");
    sessionId = session.id;
  });

  it("returns the same session when creation is repeated", async () => {
    // Pivot either replays the first answer (same X-REQUEST-ID) or reports a
    // duplicate that the client resolves by lookup: one session either way.
    const { session } = await client.createPayment(input);
    expect(session.id).toBe(sessionId);
  });

  it("reads the session by id and by reference", async () => {
    expect((await client.getPayment(sessionId)).id).toBe(sessionId);
    expect((await client.findPaymentByClientReferenceId(ref))?.id).toBe(sessionId);
    const state = await client.getPaymentState(sessionId);
    expect(state.outcome).toBe("pending");
  });

  it("plans no change while the payment is pending", async () => {
    const { plan } = await client.syncPayment({ paymentSessionId: sessionId, clientReferenceId: ref, current: "pending", amount: 10_000 });
    expect(plan).toMatchObject({ shouldFulfil: false, needsAttention: false, decision: { action: "noop" } });
  });

  it("cancels the unpaid session", async () => {
    const session = await client.cancelPayment(sessionId, "REQUESTED_BY_CUSTOMER");
    expect(session.status).toBe("CANCELLED");
  });
});
