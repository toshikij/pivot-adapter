import { PivotValidationError } from "./errors.js";
import { compareMoney, describeValue, sumMoney, type Money } from "./money.js";
import type { PaymentSession, Refund } from "./schemas.js";

/**
 * The few states an application needs. Map your own order status to these.
 * "paid", "expired", "cancelled" and "failed" are final in Pivot.
 */
export type PaymentOutcome = "pending" | "paid" | "expired" | "cancelled" | "failed";
export const PAYMENT_OUTCOMES: readonly PaymentOutcome[] = Object.freeze(["pending", "paid", "expired", "cancelled", "failed"]);

export type RefundOutcome = "pending" | "succeeded" | "failed" | "cancelled";
export const REFUND_OUTCOMES: readonly RefundOutcome[] = Object.freeze(["pending", "succeeded", "failed", "cancelled"]);

const FAILURE_CANCELLATIONS = new Set(["CHARGE_FAILED", "FRAUDULENT"]);

/**
 * Throws unless `value` is one of the payment outcomes. A stored state in another
 * spelling ("PAID", "Paid") must never reach the transition rules: it would be
 * read as a state other than the one meant.
 */
export function assertPaymentOutcome(value: unknown, field = "current"): asserts value is PaymentOutcome {
  if (!(PAYMENT_OUTCOMES as readonly unknown[]).includes(value)) {
    const message = `must be one of ${PAYMENT_OUTCOMES.join(", ")}; got ${describeValue(value)}`;
    throw new PivotValidationError(`Invalid input: ${field}: ${message}`, [{ field, message }]);
  }
}

/** Throws unless `value` is one of the refund outcomes. */
export function assertRefundOutcome(value: unknown, field = "current"): asserts value is RefundOutcome {
  if (!(REFUND_OUTCOMES as readonly unknown[]).includes(value)) {
    const message = `must be one of ${REFUND_OUTCOMES.join(", ")}; got ${describeValue(value)}`;
    throw new PivotValidationError(`Invalid input: ${field}: ${message}`, [{ field, message }]);
  }
}

export interface PaymentState {
  outcome: PaymentOutcome;
  isFinal: boolean;
  /** False when Pivot sent a status this library does not know; it is then treated as pending. */
  knownStatus: boolean;
  /**
   * Sum of captured amounts of successful charges, or null when nothing was
   * collected (or the charges are in mixed currencies; see checkPaymentMatches).
   * A PAID session without a successful charge has null here: "paid" alone is
   * never taken as proof that money arrived.
   */
  paidAmount: Money | null;
}

/** Amount collected by a successful charge: captured amount if present, else the charge amount. */
function chargeCollected(charge: PaymentSession["chargeDetails"][number]): Money {
  return charge.capturedAmount ?? charge.amount;
}

/** Money actually collected on the session according to its successful charges. */
export function collectedAmount(session: PaymentSession): Money | null {
  const successful = session.chargeDetails.filter((c) => c.status === "SUCCESS").map(chargeCollected);
  return sumMoney(successful);
}

function successfulCharges(session: PaymentSession) {
  return session.chargeDetails.filter((c) => c.status === "SUCCESS");
}

/** collectedAmount that never throws: null when the charges cannot be summed (mixed currencies). */
function safeCollected(session: PaymentSession): Money | null {
  const charges = successfulCharges(session).map(chargeCollected);
  if (charges.some((m) => m.currency !== session.amount.currency)) return null;
  return sumMoney(charges);
}

/** Maps a payment session to a PaymentOutcome. Unknown statuses are "pending", never "paid". Never throws. */
export function paymentState(session: PaymentSession): PaymentState {
  const collected = safeCollected(session);
  switch (session.status) {
    case "PAID":
      return { outcome: "paid", isFinal: true, knownStatus: true, paidAmount: collected };
    case "EXPIRED":
    case "INACTIVE":
      return { outcome: "expired", isFinal: true, knownStatus: true, paidAmount: collected };
    case "CANCELLED": {
      const reason = session.cancellationReason ?? "";
      const chargeFailed = session.chargeDetails.some((c) => c.status === "FAILED");
      const outcome = FAILURE_CANCELLATIONS.has(reason) || chargeFailed ? "failed" : "cancelled";
      return { outcome, isFinal: true, knownStatus: true, paidAmount: collected };
    }
    case "REQUIRE_PAYMENT_METHOD":
    case "REQUIRE_CONFIRMATION":
    case "REQUIRE_ACTION":
    case "ACTIVE":
    case "PROCESSING":
      return { outcome: "pending", isFinal: false, knownStatus: true, paidAmount: collected };
    default:
      return { outcome: "pending", isFinal: false, knownStatus: false, paidAmount: collected };
  }
}

export interface RefundState {
  outcome: RefundOutcome;
  isFinal: boolean;
  knownStatus: boolean;
}

export function refundState(refund: Refund): RefundState {
  switch (refund.status) {
    case "SUCCESS":
      return { outcome: "succeeded", isFinal: true, knownStatus: true };
    case "FAILED":
      return { outcome: "failed", isFinal: true, knownStatus: true };
    case "CANCELLED":
      return { outcome: "cancelled", isFinal: true, knownStatus: true };
    case "PENDING":
    case "WAITING_BANK_TRANSFER":
      return { outcome: "pending", isFinal: false, knownStatus: true };
    default:
      return { outcome: "pending", isFinal: false, knownStatus: false };
  }
}

export type TransitionAction =
  /** Move to `next`. */
  | "apply"
  /** Already in that state; nothing to do (duplicate callback). */
  | "noop"
  /** Stale or out-of-order information; keep the current state. */
  | "ignore"
  /** Money arrived after the order was closed as expired/cancelled/failed. Mark paid, then fulfil or refund. */
  | "late_payment"
  /** Pivot disagrees with a final state in a way that must not be resolved automatically. Alert a human. */
  | "conflict";

export interface TransitionDecision<S extends string> {
  action: TransitionAction;
  /** The state to store. Equal to current unless action is "apply" or "late_payment". */
  next: S;
}

/**
 * Decides how to move a stored payment from `current` to what Pivot reports.
 * States only move forward: a final state never goes back to pending, and paid
 * is never undone automatically. Money that arrives late is never ignored.
 */
export function decidePaymentTransition(current: PaymentOutcome, observed: PaymentOutcome): TransitionDecision<PaymentOutcome> {
  assertPaymentOutcome(current, "current");
  assertPaymentOutcome(observed, "observed");
  if (current === observed) return { action: "noop", next: current };
  if (current === "pending") return { action: "apply", next: observed };
  if (observed === "pending") return { action: "ignore", next: current };
  if (current === "paid") return { action: "conflict", next: current };
  if (observed === "paid") return { action: "late_payment", next: "paid" };
  // expired / cancelled / failed disagreeing with each other: the first final state wins.
  return { action: "ignore", next: current };
}

/**
 * Same rules for refunds. A refund Pivot reports as succeeded is always applied
 * (the money left), and a succeeded refund is never undone automatically.
 */
export function decideRefundTransition(current: RefundOutcome, observed: RefundOutcome): TransitionDecision<RefundOutcome> {
  assertRefundOutcome(current, "current");
  assertRefundOutcome(observed, "observed");
  if (current === observed) return { action: "noop", next: current };
  if (current === "pending") return { action: "apply", next: observed };
  if (observed === "pending") return { action: "ignore", next: current };
  if (current === "succeeded") return { action: "conflict", next: current };
  if (observed === "succeeded") return { action: "apply", next: "succeeded" };
  return { action: "ignore", next: current };
}

export interface ExpectedPayment {
  clientReferenceId: string;
  amount: Money;
}

export type PaymentMismatch =
  /** The session belongs to another clientReferenceId. */
  | "reference_mismatch"
  /** The session, or one of its successful charges, is in another currency. */
  | "currency_mismatch"
  /** The session is for a different amount than expected. */
  | "amount_mismatch"
  /** Paid, but the successful charges collected less than expected. */
  | "underpaid"
  /** Paid, but the successful charges collected more than expected. */
  | "overpaid"
  /** Pivot says PAID but shows no successful charge: no proof that money arrived. */
  | "no_collected_amount"
  /** Expired, cancelled or failed, yet a charge succeeded: money arrived on a closed session. */
  | "collected_but_not_paid";

/** Checks that the session is the one we created, for the amount we expect. */
export function checkPaymentMatches(session: PaymentSession, expected: ExpectedPayment): PaymentMismatch | null {
  if (session.clientReferenceId !== expected.clientReferenceId) return "reference_mismatch";
  if (session.amount.currency !== expected.amount.currency) return "currency_mismatch";
  if (compareMoney(session.amount, expected.amount) !== 0) return "amount_mismatch";
  if (successfulCharges(session).some((c) => chargeCollected(c).currency !== expected.amount.currency)) return "currency_mismatch";
  const state = paymentState(session);
  if (state.outcome === "paid") {
    if (state.paidAmount === null) return "no_collected_amount";
    const cmp = compareMoney(state.paidAmount, expected.amount);
    if (cmp < 0) return "underpaid";
    if (cmp > 0) return "overpaid";
  } else if (state.isFinal && state.paidAmount !== null && state.paidAmount.value > 0) {
    return "collected_but_not_paid";
  }
  return null;
}

export interface PaymentSyncPlan {
  /** What Pivot says now. */
  observed: PaymentOutcome;
  decision: TransitionDecision<PaymentOutcome>;
  /** Null when the session matches what we expected. */
  mismatch: PaymentMismatch | null;
  /** True exactly once: when this update moves the order to paid with the right amount. */
  shouldFulfil: boolean;
  /** Something needs a human: conflict, late payment, mismatch or an unknown status. */
  needsAttention: boolean;
  knownStatus: boolean;
}

/**
 * Plans the update of a stored payment from a freshly fetched session. Apply it
 * with a compare-and-set on the stored state (see README) so concurrent
 * callbacks and reconciliation jobs cannot both fulfil the same order.
 */
export function planPaymentSync(current: PaymentOutcome, session: PaymentSession, expected: ExpectedPayment): PaymentSyncPlan {
  const state = paymentState(session);
  const mismatch = checkPaymentMatches(session, expected);
  if (mismatch !== null) {
    // Never move money state on a session that is not the one we expect.
    return {
      observed: state.outcome,
      decision: { action: "conflict", next: current },
      mismatch,
      shouldFulfil: false,
      needsAttention: true,
      knownStatus: state.knownStatus,
    };
  }
  const decision = decidePaymentTransition(current, state.outcome);
  const movesToPaid = (decision.action === "apply" || decision.action === "late_payment") && decision.next === "paid";
  return {
    observed: state.outcome,
    decision,
    mismatch: null,
    shouldFulfil: movesToPaid,
    needsAttention: decision.action === "conflict" || decision.action === "late_payment" || !state.knownStatus,
    knownStatus: state.knownStatus,
  };
}

export interface RefundSyncPlan {
  /** What Pivot says now. */
  observed: RefundOutcome;
  decision: TransitionDecision<RefundOutcome>;
  /** Null when the refund is the one we expect. */
  mismatch: "reference_mismatch" | null;
  /**
   * Something needs a human: a conflict, a reference mismatch, an unknown status,
   * or a refund we had recorded as failed or cancelled that Pivot now reports as
   * succeeded (the money did leave).
   */
  needsAttention: boolean;
  knownStatus: boolean;
}

/** Plans the update of a stored refund from a freshly fetched one. Apply it with a compare-and-set. */
export function planRefundSync(current: RefundOutcome, refund: Refund, expected: { clientReferenceId: string }): RefundSyncPlan {
  assertRefundOutcome(current, "current");
  const state = refundState(refund);
  if (refund.clientReferenceId !== expected.clientReferenceId) {
    return {
      observed: state.outcome,
      decision: { action: "conflict", next: current },
      mismatch: "reference_mismatch",
      needsAttention: true,
      knownStatus: state.knownStatus,
    };
  }
  const decision = decideRefundTransition(current, state.outcome);
  const finalStateChanged = current !== "pending" && decision.next !== current;
  return {
    observed: state.outcome,
    decision,
    mismatch: null,
    needsAttention: decision.action === "conflict" || finalStateChanged || !state.knownStatus,
    knownStatus: state.knownStatus,
  };
}
