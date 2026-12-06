import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PAYMENT_SESSION_STATUSES, parsePaymentSession, parseRefund } from "../src/schemas.js";
import {
  PAYMENT_OUTCOMES,
  REFUND_OUTCOMES,
  checkPaymentMatches,
  collectedAmount,
  decidePaymentTransition,
  decideRefundTransition,
  paymentState,
  planPaymentSync,
  refundState,
  type PaymentOutcome,
  type RefundOutcome,
} from "../src/status.js";
import { chargeData, refundData, sessionData } from "./helpers.js";

const session = (overrides: Record<string, unknown> = {}) => parsePaymentSession(sessionData(overrides));
const expected = { clientReferenceId: "order-1", amount: { value: 49000, currency: "IDR" } };

describe("paymentState", () => {
  it.each([
    ["REQUIRE_PAYMENT_METHOD", "pending", false],
    ["REQUIRE_CONFIRMATION", "pending", false],
    ["REQUIRE_ACTION", "pending", false],
    ["ACTIVE", "pending", false],
    ["PROCESSING", "pending", false],
    ["PAID", "paid", true],
    ["EXPIRED", "expired", true],
    ["INACTIVE", "expired", true],
    ["CANCELLED", "cancelled", true],
  ] as const)("%s -> %s", (status, outcome, isFinal) => {
    const state = paymentState(session({ status }));
    expect(state).toMatchObject({ outcome, isFinal, knownStatus: true });
  });

  it("covers every documented status", () => {
    for (const status of PAYMENT_SESSION_STATUSES) expect(paymentState(session({ status })).knownStatus).toBe(true);
  });

  it("an unknown status is pending, never paid", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => !(PAYMENT_SESSION_STATUSES as readonly string[]).includes(s)),
        (status) => {
          const state = paymentState(session({ status, chargeDetails: [chargeData()] }));
          expect(state).toMatchObject({ outcome: "pending", isFinal: false, knownStatus: false });
        },
      ),
    );
    // Case matters: "paid" is not "PAID".
    expect(paymentState(session({ status: "paid" })).outcome).toBe("pending");
  });

  it.each([
    ["CHARGE_FAILED", [], "failed"],
    ["FRAUDULENT", [], "failed"],
    ["REQUESTED_BY_CUSTOMER", [], "cancelled"],
    ["VOID_SESSION", [], "cancelled"],
    ["DUPLICATED", [], "cancelled"],
    [null, [], "cancelled"],
    [undefined, [], "cancelled"],
    ["REQUESTED_BY_CUSTOMER", [chargeData({ status: "FAILED", capturedAmount: null })], "failed"],
  ])("CANCELLED with reason %s -> %s", (cancellationReason, chargeDetails, outcome) => {
    expect(paymentState(session({ status: "CANCELLED", cancellationReason, chargeDetails })).outcome).toBe(outcome);
  });

  it("PAID without a successful charge has no paid amount: PAID alone is not proof of money", () => {
    expect(paymentState(session({ status: "PAID" })).paidAmount).toBeNull();
    expect(paymentState(session({ status: "PAID", chargeDetails: [chargeData({ status: "FAILED" })] })).paidAmount).toBeNull();
    expect(paymentState(session({ status: "PAID", chargeDetails: [chargeData({ status: "WAITING_FOR_CAPTURE" })] })).paidAmount).toBeNull();
  });

  it("never throws on charges in mixed currencies", () => {
    const s = session({ status: "PAID", chargeDetails: [chargeData(), chargeData({ capturedAmount: { value: 1, currency: "USD" } })] });
    expect(paymentState(s)).toMatchObject({ outcome: "paid", paidAmount: null });
  });

  it("paidAmount sums captured amounts of successful charges only", () => {
    const s = session({
      status: "PAID",
      chargeDetails: [
        chargeData({ id: "a", capturedAmount: { value: 20000, currency: "IDR" } }),
        chargeData({ id: "b", capturedAmount: null, amount: { value: 29000, currency: "IDR" } }),
        chargeData({ id: "c", status: "FAILED", capturedAmount: { value: 99999, currency: "IDR" } }),
        chargeData({ id: "d", status: "EXPIRED" }),
      ],
    });
    expect(paymentState(s).paidAmount).toEqual({ value: 49000, currency: "IDR" });
    expect(collectedAmount(s)).toEqual({ value: 49000, currency: "IDR" });
  });

  it("a pending session with a successful charge reports the collected amount", () => {
    expect(paymentState(session({ status: "PROCESSING", chargeDetails: [chargeData()] })).paidAmount).toEqual({ value: 49000, currency: "IDR" });
    expect(paymentState(session({ status: "PROCESSING" })).paidAmount).toBeNull();
    expect(paymentState(session({ status: "BRAND_NEW", chargeDetails: [chargeData()] })).paidAmount).not.toBeNull();
  });
});

describe("refundState", () => {
  it.each([
    ["PENDING", "pending", false, true],
    ["WAITING_BANK_TRANSFER", "pending", false, true],
    ["SUCCESS", "succeeded", true, true],
    ["FAILED", "failed", true, true],
    ["CANCELLED", "cancelled", true, true],
    ["SOMETHING_NEW", "pending", false, false],
    ["success", "pending", false, false],
  ] as const)("%s -> %s", (status, outcome, isFinal, knownStatus) => {
    expect(refundState(parseRefund(refundData({ status })))).toEqual({ outcome, isFinal, knownStatus });
  });
});

describe("decidePaymentTransition: every pair", () => {
  const table: Record<PaymentOutcome, Record<PaymentOutcome, [string, PaymentOutcome]>> = {
    pending: {
      pending: ["noop", "pending"],
      paid: ["apply", "paid"],
      expired: ["apply", "expired"],
      cancelled: ["apply", "cancelled"],
      failed: ["apply", "failed"],
    },
    paid: {
      pending: ["ignore", "paid"],
      paid: ["noop", "paid"],
      expired: ["conflict", "paid"],
      cancelled: ["conflict", "paid"],
      failed: ["conflict", "paid"],
    },
    expired: {
      pending: ["ignore", "expired"],
      paid: ["late_payment", "paid"],
      expired: ["noop", "expired"],
      cancelled: ["ignore", "expired"],
      failed: ["ignore", "expired"],
    },
    cancelled: {
      pending: ["ignore", "cancelled"],
      paid: ["late_payment", "paid"],
      expired: ["ignore", "cancelled"],
      cancelled: ["noop", "cancelled"],
      failed: ["ignore", "cancelled"],
    },
    failed: {
      pending: ["ignore", "failed"],
      paid: ["late_payment", "paid"],
      expired: ["ignore", "failed"],
      cancelled: ["ignore", "failed"],
      failed: ["noop", "failed"],
    },
  };
  for (const current of PAYMENT_OUTCOMES) {
    for (const observed of PAYMENT_OUTCOMES) {
      const [action, next] = table[current][observed];
      it(`${current} + ${observed} -> ${action} (${next})`, () => {
        expect(decidePaymentTransition(current, observed)).toEqual({ action, next });
      });
    }
  }

  it("invariants hold for any sequence of observations", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...PAYMENT_OUTCOMES), { maxLength: 30 }), (observations) => {
        let state: PaymentOutcome = "pending";
        let everPaid = false;
        for (const observed of observations) {
          if (observed === "paid") everPaid = true;
          const before = state;
          state = decidePaymentTransition(state, observed).next;
          // Never back to pending once final; never leave paid.
          if (before !== "pending") expect(state).not.toBe("pending");
          if (before === "paid") expect(state).toBe("paid");
        }
        // If Pivot ever said paid, we end in paid: money is never lost.
        expect(state === "paid").toBe(everPaid);
      }),
      { numRuns: 3000 },
    );
  });
});

describe("decideRefundTransition: every pair", () => {
  const table: Record<RefundOutcome, Record<RefundOutcome, [string, RefundOutcome]>> = {
    pending: { pending: ["noop", "pending"], succeeded: ["apply", "succeeded"], failed: ["apply", "failed"], cancelled: ["apply", "cancelled"] },
    succeeded: { pending: ["ignore", "succeeded"], succeeded: ["noop", "succeeded"], failed: ["conflict", "succeeded"], cancelled: ["conflict", "succeeded"] },
    failed: { pending: ["ignore", "failed"], succeeded: ["apply", "succeeded"], failed: ["noop", "failed"], cancelled: ["ignore", "failed"] },
    cancelled: { pending: ["ignore", "cancelled"], succeeded: ["apply", "succeeded"], failed: ["ignore", "cancelled"], cancelled: ["noop", "cancelled"] },
  };
  for (const current of REFUND_OUTCOMES) {
    for (const observed of REFUND_OUTCOMES) {
      const [action, next] = table[current][observed];
      it(`${current} + ${observed} -> ${action} (${next})`, () => {
        expect(decideRefundTransition(current, observed)).toEqual({ action, next });
      });
    }
  }

  it("a refund Pivot reports as succeeded always ends succeeded", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...REFUND_OUTCOMES), { maxLength: 30 }), (observations) => {
        let state: RefundOutcome = "pending";
        for (const observed of observations) state = decideRefundTransition(state, observed).next;
        expect(state === "succeeded").toBe(observations.includes("succeeded"));
      }),
      { numRuns: 3000 },
    );
  });
});

describe("checkPaymentMatches", () => {
  it.each([
    ["match", {}, expected, null],
    ["other reference", { clientReferenceId: "order-2" }, expected, "reference_mismatch"],
    ["other currency", { amount: { value: 49000, currency: "USD" } }, expected, "currency_mismatch"],
    ["other amount", { amount: { value: 49001, currency: "IDR" } }, expected, "amount_mismatch"],
    ["paid in full", { status: "PAID", chargeDetails: [chargeData()] }, expected, null],
    ["paid without charges", { status: "PAID" }, expected, "no_collected_amount"],
    ["paid with only a failed charge", { status: "PAID", chargeDetails: [chargeData({ status: "FAILED" })] }, expected, "no_collected_amount"],
    ["paid with charges in mixed currencies", { status: "PAID", chargeDetails: [chargeData(), chargeData({ capturedAmount: { value: 1, currency: "USD" } })] }, expected, "currency_mismatch"],
    ["expired with a successful charge", { status: "EXPIRED", chargeDetails: [chargeData()] }, expected, "collected_but_not_paid"],
    ["voided with a successful charge", { status: "CANCELLED", cancellationReason: "VOID_SESSION", chargeDetails: [chargeData()] }, expected, "collected_but_not_paid"],
    ["inactive with a successful charge", { status: "INACTIVE", chargeDetails: [chargeData()] }, expected, "collected_but_not_paid"],
    ["expired with a zero capture", { status: "EXPIRED", chargeDetails: [chargeData({ capturedAmount: { value: 0, currency: "IDR" } })] }, expected, null],
    ["expired with only failed charges", { status: "EXPIRED", chargeDetails: [chargeData({ status: "FAILED" })] }, expected, null],
    ["underpaid", { status: "PAID", chargeDetails: [chargeData({ capturedAmount: { value: 48999, currency: "IDR" } })] }, expected, "underpaid"],
    ["overpaid", { status: "PAID", chargeDetails: [chargeData({ capturedAmount: { value: 49001, currency: "IDR" } })] }, expected, "overpaid"],
    ["paid in other currency", { status: "PAID", chargeDetails: [chargeData({ capturedAmount: { value: 49000, currency: "USD" } })] }, expected, "currency_mismatch"],
    ["pending and partially collected is fine", { status: "PROCESSING", chargeDetails: [chargeData({ capturedAmount: { value: 1, currency: "IDR" } })] }, expected, null],
  ] as const)("%s", (_, overrides, exp, result) => {
    expect(checkPaymentMatches(session(overrides), exp)).toBe(result);
  });
});

describe("planPaymentSync", () => {
  it("fulfils exactly when pending moves to paid with the right amount", () => {
    const plan = planPaymentSync("pending", session({ status: "PAID", chargeDetails: [chargeData()] }), expected);
    expect(plan).toEqual({ observed: "paid", decision: { action: "apply", next: "paid" }, mismatch: null, shouldFulfil: true, needsAttention: false, knownStatus: true });
  });

  it("does not fulfil twice (duplicate callback)", () => {
    const plan = planPaymentSync("paid", session({ status: "PAID", chargeDetails: [chargeData()] }), expected);
    expect(plan.decision.action).toBe("noop");
    expect(plan.shouldFulfil).toBe(false);
    expect(plan.needsAttention).toBe(false);
  });

  it("late payment fulfils and needs attention", () => {
    const plan = planPaymentSync("expired", session({ status: "PAID", chargeDetails: [chargeData()] }), expected);
    expect(plan.decision).toEqual({ action: "late_payment", next: "paid" });
    expect(plan.shouldFulfil).toBe(true);
    expect(plan.needsAttention).toBe(true);
  });

  it("never fulfils a PAID session that shows no successful charge", () => {
    const plan = planPaymentSync("pending", session({ status: "PAID" }), expected);
    expect(plan).toMatchObject({ decision: { action: "conflict", next: "pending" }, mismatch: "no_collected_amount", shouldFulfil: false, needsAttention: true });
  });

  it("alerts instead of closing a session that collected money", () => {
    for (const status of ["EXPIRED", "INACTIVE", "CANCELLED"]) {
      const plan = planPaymentSync("pending", session({ status, cancellationReason: "VOID_SESSION", chargeDetails: [chargeData()] }), expected);
      expect(plan).toMatchObject({ decision: { action: "conflict", next: "pending" }, mismatch: "collected_but_not_paid", shouldFulfil: false, needsAttention: true });
    }
  });

  it("plans a currency mismatch instead of throwing on mixed-currency charges", () => {
    const s = session({ status: "PAID", chargeDetails: [chargeData(), chargeData({ capturedAmount: { value: 1, currency: "USD" } })] });
    expect(planPaymentSync("pending", s, expected)).toMatchObject({ mismatch: "currency_mismatch", shouldFulfil: false, needsAttention: true });
  });

  it("paid then expired is a conflict, not a reversal", () => {
    const plan = planPaymentSync("paid", session({ status: "EXPIRED" }), expected);
    expect(plan.decision).toEqual({ action: "conflict", next: "paid" });
    expect(plan.shouldFulfil).toBe(false);
    expect(plan.needsAttention).toBe(true);
  });

  it("an amount mismatch never moves state, even to paid", () => {
    const plan = planPaymentSync("pending", session({ status: "PAID", chargeDetails: [chargeData({ capturedAmount: { value: 1000, currency: "IDR" } })] }), expected);
    expect(plan).toEqual({
      observed: "paid",
      decision: { action: "conflict", next: "pending" },
      mismatch: "underpaid",
      shouldFulfil: false,
      needsAttention: true,
      knownStatus: true,
    });
  });

  it("a session for another reference never moves state", () => {
    const plan = planPaymentSync("pending", session({ clientReferenceId: "someone-else", status: "PAID" }), expected);
    expect(plan.mismatch).toBe("reference_mismatch");
    expect(plan.decision.next).toBe("pending");
  });

  it("an unknown status keeps pending and needs attention", () => {
    const plan = planPaymentSync("pending", session({ status: "ON_HOLD" }), expected);
    expect(plan).toMatchObject({ observed: "pending", decision: { action: "noop", next: "pending" }, shouldFulfil: false, needsAttention: true, knownStatus: false });
  });

  it("expiry applies without fulfilment", () => {
    const plan = planPaymentSync("pending", session({ status: "EXPIRED" }), expected);
    expect(plan).toMatchObject({ decision: { action: "apply", next: "expired" }, shouldFulfil: false, needsAttention: false });
  });

  it("shouldFulfil is true only when the stored state becomes paid from a non-paid state", () => {
    fc.assert(
      fc.property(fc.constantFrom(...PAYMENT_OUTCOMES), fc.constantFrom(...PAYMENT_SESSION_STATUSES, "UNKNOWN"), (current, status) => {
        const plan = planPaymentSync(current, session({ status }), expected);
        expect(plan.shouldFulfil).toBe(current !== "paid" && plan.decision.next === "paid");
      }),
    );
  });
});
