import { createTokenManager, type TokenManager } from "./auth.js";
import { verifyCallback, type CallbackInput, type PaymentCallbackEvent, type RefundCallbackEvent, type VerifiedCallback } from "./callbacks.js";
import { resolveConfig, safeLog, type PivotClientOptions, type PivotEnvironment, type ResolvedConfig } from "./config.js";
import { PivotAmbiguousOutcomeError, PivotApiError, PivotConfigError, PivotConflictError, PivotEnvironmentError, PivotError, PivotResponseError, PivotStateError } from "./errors.js";
import { deriveIdempotencyKey } from "./idempotency.js";
import { fromMinorUnits, moneyEquals, toMinorUnits, type Money } from "./money.js";
import {
  buildCaptureRequest,
  buildConfirmRequest,
  buildCreatePaymentRequest,
  buildCreateRefundRequest,
  buildSimulateRequest,
  validateCancellationReason,
  validateClientReferenceId,
  validateList,
  validateResourceId,
  type CancellationReason,
  type CaptureInput,
  type ConfirmPaymentInput,
  type CreatePaymentInput,
  type CreateRefundInput,
  type ListInput,
  type SimulatePaymentInput,
} from "./requests.js";
import {
  parseCapture,
  parseChargeList,
  parsePagination,
  parsePaymentSession,
  parsePaymentSessionList,
  parseRefund,
  parseRefundList,
  parseSimulation,
  type Capture,
  type Charge,
  type Pagination,
  type PaymentSession,
  type Refund,
} from "./schemas.js";
import { runReconciliation, validateReconcileInput, type ReconcileControls, type ReconcileHooks, type ReconcileReport } from "./reconcile.js";
import {
  assertPaymentOutcome,
  assertRefundOutcome,
  paymentState,
  planPaymentSync,
  planRefundSync,
  refundState,
  type PaymentOutcome,
  type PaymentState,
  type PaymentSyncPlan,
  type RefundOutcome,
  type RefundState,
  type RefundSyncPlan,
} from "./status.js";
import { Transport } from "./transport.js";

export interface CallOptions {
  /** Abort the call. A call aborted mid-flight may still have been processed by Pivot. */
  signal?: AbortSignal | undefined;
}

export interface Page<T> {
  items: T[];
  pagination: Pagination;
}

export interface CreatePaymentResult {
  session: PaymentSession;
  /**
   * True when the call failed (or Pivot reported a duplicate) and the session
   * was then found by looking up clientReferenceId. False when Pivot answered
   * the call itself, which includes Pivot replaying an earlier answer for the
   * same idempotency key. Either way there is exactly one session for this
   * reference, so treat both the same.
   */
  recovered: boolean;
}

export interface CreateRefundResult {
  refund: Refund;
  /** True when an existing refund with this clientReferenceId was returned instead of a new one. */
  recovered: boolean;
}

export type ConfirmedCallback =
  | { kind: "payment"; event: PaymentCallbackEvent; session: PaymentSession; state: PaymentState }
  | { kind: "refund"; event: RefundCallbackEvent; refund: Refund; state: RefundState }
  | { kind: "unknown"; event: string; data: Record<string, unknown> };

export interface SyncPaymentInput {
  /** Pivot's session id, if you stored it. Otherwise the session is found by clientReferenceId. */
  paymentSessionId?: string | undefined;
  clientReferenceId: string;
  /** The state you have stored now. */
  current: PaymentOutcome;
  /** The amount you expect to be paid, in major units. */
  amount: number | string;
  currency?: string | undefined;
}

export interface SyncPaymentResult {
  /** Null when Pivot has no session for this reference (it was never created). */
  session: PaymentSession | null;
  plan: PaymentSyncPlan | null;
}

export interface SyncRefundInput {
  /** Pivot's refund id, if you stored it. Otherwise the refund is found by clientReferenceId. */
  refundId?: string | undefined;
  clientReferenceId: string;
  /** The state you have stored now. */
  current: RefundOutcome;
}

export interface SyncRefundResult {
  /** Null when Pivot has no refund for this reference (it was never created). */
  refund: Refund | null;
  plan: RefundSyncPlan | null;
}

/** One of your payments that is not settled yet, as reconcilePayments needs it. Extra fields are passed through to your hooks. */
export interface PaymentRecord {
  clientReferenceId: string;
  paymentSessionId?: string | null | undefined;
  /** The state stored now; `apply` must compare-and-set against exactly this value. */
  current: PaymentOutcome;
  /** The amount you expect to be paid, in major units. */
  amount: number | string;
  currency?: string | undefined;
}

/** One of your refunds that is not settled yet, as reconcileRefunds needs it. */
export interface RefundRecord {
  clientReferenceId: string;
  refundId?: string | null | undefined;
  current: RefundOutcome;
}

export interface PaymentSync {
  session: PaymentSession;
  plan: PaymentSyncPlan;
}

export interface RefundSync {
  refund: Refund;
  plan: RefundSyncPlan;
}

export interface ReconcilePaymentsInput<R extends PaymentRecord = PaymentRecord> extends ReconcileHooks<R, PaymentSync>, ReconcileControls {
  /** Your unsettled payments: an array, or an (async) iterable such as a database cursor. */
  payments: Iterable<R> | AsyncIterable<R>;
}

export interface ReconcileRefundsInput<R extends RefundRecord = RefundRecord> extends ReconcileHooks<R, RefundSync>, ReconcileControls {
  /** Your unsettled refunds: an array, or an (async) iterable such as a database cursor. */
  refunds: Iterable<R> | AsyncIterable<R>;
}

/** A confirm took effect: the session moved on to collecting the payment. */
const CONFIRMED_STATUSES = new Set(["REQUIRE_ACTION", "PROCESSING", "PAID"]);
/** Closed without payment: no change can happen any more. */
const CLOSED_STATUSES = new Set(["CANCELLED", "EXPIRED", "INACTIVE"]);
/** Final statuses, whose charge details decide whether money arrived. */
const FINAL_STATUSES = new Set(["PAID", ...CLOSED_STATUSES]);

/**
 * The one item with this reference, or null. Refuses to answer "none" from a
 * list that was not narrowed to the reference (the match could be on another page).
 */
function exactlyOne<T extends { clientReferenceId: string }>(items: T[], ref: string, pagination: Pagination, what: string): T | null {
  const matches = items.filter((item) => item.clientReferenceId === ref);
  if (matches.length > 1) throw new PivotConflictError(`Pivot has ${matches.length} ${what} for clientReferenceId ${ref}`);
  if (matches.length === 0 && pagination.totalItems > items.length) {
    throw new PivotResponseError(`Pivot returned ${items.length} of ${pagination.totalItems} ${what} without one for clientReferenceId ${ref}; cannot tell whether one exists`, 200);
  }
  return matches[0] ?? null;
}

/** Errors after which a lookup can tell whether the operation took effect. */
export function worthLookingUp(error: unknown): boolean {
  if (!(error instanceof PivotError)) return false;
  // A conflict is a definite finding about what Pivot holds: surface it, never paper over it with a lookup.
  if (error instanceof PivotConflictError) return false;
  if (error.mayHaveSucceeded) return true;
  return error instanceof PivotApiError && error.status === 409;
}

/**
 * Client for the Pivot Payment API. Create one per process and reuse it: it
 * caches the access token.
 */
export class PivotClient {
  readonly environment: PivotEnvironment;
  private readonly config: ResolvedConfig;
  private readonly transport: Transport;
  private readonly tokens: TokenManager;

  constructor(options: PivotClientOptions) {
    this.config = resolveConfig(options);
    this.environment = this.config.environment;
    this.transport = new Transport(this.config);
    this.tokens = createTokenManager(this.transport, this.config.now, this.config.tokenRefreshSkewMs);
    this.transport.setTokenProvider(this.tokens);
  }

  private log(level: "info" | "warn", message: string, fields: Record<string, unknown>): void {
    safeLog(this.config.logger, level, message, fields);
  }

  // ---------------------------------------------------------------- payments

  /**
   * Creates a payment session. Safe to call again with the same clientReferenceId
   * after any failure: Pivot allows one session per reference, and a lost
   * response is recovered by looking the session up. It never creates two.
   *
   * Throws PivotConflictError when the reference already belongs to a session
   * with a different amount, and PivotAmbiguousOutcomeError when neither the
   * call nor the lookup got an answer (retry later with the same reference).
   */
  async createPayment(input: CreatePaymentInput, options: CallOptions = {}): Promise<CreatePaymentResult> {
    const built = buildCreatePaymentRequest(input, this.config.now());
    const ref = input.clientReferenceId;
    const expected: Money = { value: fromMinorUnits(built.amountMinor as bigint, built.currency), currency: built.currency };
    const check = (session: PaymentSession): PaymentSession => {
      if (session.clientReferenceId !== ref) {
        throw new PivotConflictError(`Pivot returned session ${session.id} for clientReferenceId ${session.clientReferenceId}, expected ${ref}`);
      }
      if (!moneyEquals(session.amount, expected)) {
        throw new PivotConflictError(
          `clientReferenceId ${ref} belongs to a session for ${session.amount.currency} ${session.amount.value}, not ${expected.currency} ${expected.value}`,
        );
      }
      return session;
    };
    try {
      const response = await this.transport.send({
        operation: "payments.create",
        method: "POST",
        path: "/v2/payments",
        body: built.body,
        idempotencyKey: built.idempotencyKey ?? deriveIdempotencyKey("payments.create", ref),
        auth: "token",
        signal: options.signal,
      });
      return { session: check(parsePaymentSession(response.data, true)), recovered: false };
    } catch (error) {
      if (!worthLookingUp(error)) throw error;
      let existing: PaymentSession | null;
      try {
        existing = await this.findPaymentByClientReferenceId(ref, options);
      } catch (lookupError) {
        // Two sessions for one reference is a definite fact, not an unknown.
        if (lookupError instanceof PivotConflictError) throw lookupError;
        throw new PivotAmbiguousOutcomeError("payments.create", ref, error, lookupError);
      }
      if (!existing) throw error;
      this.log("warn", "pivot payment session recovered by lookup", { clientReferenceId: ref, sessionId: existing.id, cause: (error as Error).name });
      return { session: check(existing), recovered: true };
    }
  }

  async getPayment(paymentSessionId: string, options: CallOptions = {}): Promise<PaymentSession> {
    const id = validateResourceId(paymentSessionId, "paymentSessionId");
    const response = await this.transport.send({
      operation: "payments.get",
      method: "GET",
      path: `/v2/payments/${encodeURIComponent(id)}`,
      auth: "token",
      signal: options.signal,
    });
    const session = parsePaymentSession(response.data);
    if (session.id !== id) throw new PivotConflictError(`Asked for payment session ${id} but Pivot returned ${session.id}`);
    return session;
  }

  /** The session for one of your references, or null if Pivot has none. */
  async findPaymentByClientReferenceId(clientReferenceId: string, options: CallOptions = {}): Promise<PaymentSession | null> {
    const ref = validateClientReferenceId(clientReferenceId);
    const response = await this.transport.send({
      operation: "payments.findByClientReferenceId",
      method: "GET",
      path: "/v2/payments",
      query: { clientReferenceId: ref },
      auth: "token",
      signal: options.signal,
    });
    const items = parsePaymentSessionList(response.data);
    return exactlyOne(items, ref, parsePagination(response.pagination, items.length), "payment sessions");
  }

  async listPayments(input?: ListInput, options: CallOptions = {}): Promise<Page<PaymentSession>> {
    const query = validateList(input);
    const response = await this.transport.send({ operation: "payments.list", method: "GET", path: "/v2/payments", query, auth: "token", signal: options.signal });
    const items = parsePaymentSessionList(response.data);
    return { items, pagination: parsePagination(response.pagination, items.length) };
  }

  /** Fetches the session and maps it to a PaymentOutcome. */
  async getPaymentState(paymentSessionId: string, options: CallOptions = {}): Promise<PaymentState & { session: PaymentSession }> {
    const session = await this.withCharges(await this.getPayment(paymentSessionId, options), options);
    return { ...paymentState(session), session };
  }

  /**
   * Adds charge details to a final session that came without them, so the
   * money actually collected is always known before anything is decided.
   */
  private async withCharges(session: PaymentSession, options: CallOptions): Promise<PaymentSession> {
    if (!FINAL_STATUSES.has(session.status) || session.chargeDetails.length > 0) return session;
    const charges = await this.findChargesByClientReferenceId(session.clientReferenceId, options);
    return { ...session, chargeDetails: charges.filter((c) => c.paymentSessionId === session.id) };
  }

  /** Confirms a session created with autoConfirm: false. Retry-safe. */
  async confirmPayment(paymentSessionId: string, input: ConfirmPaymentInput, options: CallOptions = {}): Promise<PaymentSession> {
    const id = validateResourceId(paymentSessionId, "paymentSessionId");
    const built = buildConfirmRequest(input);
    try {
      const response = await this.transport.send({
        operation: "payments.confirm",
        method: "POST",
        path: `/v2/payments/${encodeURIComponent(id)}/confirm`,
        body: built.body,
        // Keyed on the body too: confirming again with another payment method after
        // a definite failure must not replay the earlier answer.
        idempotencyKey: built.idempotencyKey ?? deriveIdempotencyKey("payments.confirm", `${id}:${JSON.stringify(built.body)}`),
        auth: "token",
        signal: options.signal,
      });
      return parsePaymentSession(response.data, true);
    } catch (error) {
      return this.recoverSessionState(
        "payments.confirm",
        id,
        error,
        options,
        (s) => CONFIRMED_STATUSES.has(s.status) && s.paymentMethod?.type === input.paymentMethod.type,
        (s) => CLOSED_STATUSES.has(s.status) || (s.status === "PAID" && s.paymentMethod?.type !== input.paymentMethod.type),
      );
    }
  }

  /**
   * Cancels an unpaid session (status REQUIRE_PAYMENT_METHOD or REQUIRE_CONFIRMATION).
   * Retry-safe: if it is already cancelled, the cancelled session is returned.
   * If the customer paid in the meantime, the error is rethrown: check the session.
   */
  async cancelPayment(paymentSessionId: string, reason: CancellationReason, options: CallOptions = {}): Promise<PaymentSession> {
    const id = validateResourceId(paymentSessionId, "paymentSessionId");
    const cancellationReason = validateCancellationReason(reason);
    try {
      const response = await this.transport.send({
        operation: "payments.cancel",
        method: "POST",
        path: `/v2/payments/${encodeURIComponent(id)}/cancel`,
        body: { cancellationReason },
        idempotencyKey: deriveIdempotencyKey("payments.cancel", id),
        auth: "token",
        signal: options.signal,
      });
      return parsePaymentSession(response.data, true);
    } catch (error) {
      return this.recoverSessionState(
        "payments.cancel",
        id,
        error,
        options,
        (s) => s.status === "CANCELLED",
        // A paid or expired session can never be cancelled, even by a request still in flight.
        (s) => s.status === "PAID" || CLOSED_STATUSES.has(s.status),
      );
    }
  }

  /**
   * After a failed state change, fetch the session: if it already shows the
   * change took effect (an earlier attempt succeeded), return it.
   */
  private async recoverSessionState(
    operation: string,
    id: string,
    error: unknown,
    options: CallOptions,
    done: (session: PaymentSession) => boolean,
    impossible: (session: PaymentSession) => boolean,
  ): Promise<PaymentSession> {
    const stateError = error instanceof PivotApiError && (error.status === 400 || error.status === 409 || error.status === 422);
    if (!worthLookingUp(error) && !stateError) throw error;
    let session: PaymentSession;
    try {
      session = await this.getPayment(id, options);
    } catch (lookupError) {
      if ((error as PivotError).mayHaveSucceeded) throw new PivotAmbiguousOutcomeError(operation, id, error, lookupError);
      throw error;
    }
    if (!done(session)) {
      if (impossible(session)) {
        throw new PivotStateError(`${operation}: session ${id} is ${session.status}; the change did not and cannot happen`, session, { cause: error });
      }
      throw error;
    }
    this.log("warn", "pivot state change recovered by lookup", { operation, sessionId: id, status: session.status });
    return session;
  }

  /**
   * Captures an authorized card payment (captureMethod MANUAL). Not looked up
   * on failure: if the error has mayHaveSucceeded, check the session before
   * capturing again with a new idempotencyKey.
   */
  async capturePayment(paymentSessionId: string, input: CaptureInput, options: CallOptions = {}): Promise<Capture> {
    const id = validateResourceId(paymentSessionId, "paymentSessionId");
    const built = buildCaptureRequest(input);
    const response = await this.transport.send({
      operation: "payments.capture",
      method: "POST",
      path: `/v2/payments/${encodeURIComponent(id)}/capture`,
      body: built.body,
      idempotencyKey: built.idempotencyKey ?? deriveIdempotencyKey("payments.capture", `${id}:${built.amountMinor?.toString() ?? "full"}`),
      auth: "token",
      signal: options.signal,
    });
    return parseCapture(response.data, true);
  }

  /** Charges for one of your references (useful for MULTIPLE-type and reconciliation). */
  async findChargesByClientReferenceId(clientReferenceId: string, options: CallOptions = {}): Promise<Charge[]> {
    const ref = validateClientReferenceId(clientReferenceId);
    const response = await this.transport.send({
      operation: "charges.findByClientReferenceId",
      method: "GET",
      path: "/v2/charges",
      query: { clientReferenceId: ref, perPage: 100 },
      auth: "token",
      signal: options.signal,
    });
    const items = parseChargeList(response.data);
    const pagination = parsePagination(response.pagination, items.length);
    // A charge left on a later page could be the payment: refuse to answer from a partial list.
    if (pagination.totalItems > items.length) {
      throw new PivotResponseError(`Pivot returned ${items.length} of ${pagination.totalItems} charges for clientReferenceId ${ref}`, 200);
    }
    return items.filter((c) => c.paymentSessionClientReferenceId === ref);
  }

  /**
   * Sandbox only: pays (SUCCESS) or expires a QRIS, virtual account or e-wallet
   * session. Refuses to run in production without sending anything.
   */
  async simulatePayment(input: SimulatePaymentInput, options: CallOptions = {}): Promise<boolean> {
    if (this.environment !== "sandbox") throw new PivotEnvironmentError("simulatePayment is only available in the sandbox");
    const body = buildSimulateRequest(input);
    const response = await this.transport.send({
      operation: "payments.simulate",
      method: "POST",
      path: "/v2/payments/simulations",
      body,
      auth: "token",
      signal: options.signal,
    });
    return parseSimulation(response.data);
  }

  /**
   * Fetches the session and plans how to update your stored state (see
   * planPaymentSync). Use it in webhooks and in a periodic job over pending orders.
   */
  async syncPayment(input: SyncPaymentInput, options: CallOptions = {}): Promise<SyncPaymentResult> {
    const ref = validateClientReferenceId(input.clientReferenceId);
    assertPaymentOutcome(input.current, "current");
    const currency = input.currency ?? "IDR";
    const expected: Money = { value: fromMinorUnits(toMinorUnits(input.amount, currency), currency), currency };
    // A list entry may lack charge details, so always plan from the full session.
    const found = input.paymentSessionId === undefined ? await this.findPaymentByClientReferenceId(ref, options) : null;
    const id = input.paymentSessionId ?? found?.id;
    const session = id === undefined ? null : await this.withCharges(await this.getPayment(id, options), options);
    return session === null
      ? { session: null, plan: null }
      : { session, plan: planPaymentSync(input.current, session, { clientReferenceId: ref, amount: expected }) };
  }

  /**
   * Reconciles your unsettled payments against Pivot: the safety net for
   * webhooks that never arrived. For each record it fetches the session, plans
   * the update, and calls your `apply` when the stored state must change. Run it
   * on a schedule over every payment you still hold as pending (see README).
   *
   * It validates its input, then never throws: per-record failures, an abort,
   * the time budget and a failing source are all in the returned report.
   */
  async reconcilePayments<R extends PaymentRecord>(input: ReconcilePaymentsInput<R>): Promise<ReconcileReport> {
    const settings = validateReconcileInput((input as Partial<ReconcilePaymentsInput<R>> | null)?.payments, "payments", input, input);
    const report = await runReconciliation(
      input.payments,
      async (record, signal) => {
        const result = await this.syncPayment(
          {
            paymentSessionId: record.paymentSessionId ?? undefined,
            clientReferenceId: record.clientReferenceId,
            current: record.current,
            amount: record.amount,
            currency: record.currency,
          },
          { signal },
        );
        return result.session === null ? null : (result as PaymentSync);
      },
      input,
      settings,
      this.config.now,
    );
    this.logReport("payments", report);
    return report;
  }

  private logReport(kind: string, report: ReconcileReport): void {
    const { checked, changed, raced, unchanged, notFound, needsAttention, stopped } = report;
    const failed = report.failed.length;
    const level = failed > 0 || stopped !== "completed" ? "warn" : "info";
    this.log(level, "pivot reconciliation finished", { kind, checked, changed, raced, unchanged, notFound, needsAttention, failed, stopped });
  }

  // ----------------------------------------------------------------- refunds

  /**
   * Fetches the refund and plans how to update your stored state (see
   * planRefundSync). Use it in webhooks and in reconcileRefunds.
   */
  async syncRefund(input: SyncRefundInput, options: CallOptions = {}): Promise<SyncRefundResult> {
    const ref = validateClientReferenceId(input.clientReferenceId);
    assertRefundOutcome(input.current, "current");
    const refund = input.refundId === undefined ? await this.findRefundByClientReferenceId(ref, options) : await this.getRefund(input.refundId, options);
    if (!refund) return { refund: null, plan: null };
    return { refund, plan: planRefundSync(input.current, refund, { clientReferenceId: ref }) };
  }

  /** Same as reconcilePayments, for refunds you still hold as pending. */
  async reconcileRefunds<R extends RefundRecord>(input: ReconcileRefundsInput<R>): Promise<ReconcileReport> {
    const settings = validateReconcileInput((input as Partial<ReconcileRefundsInput<R>> | null)?.refunds, "refunds", input, input);
    const report = await runReconciliation(
      input.refunds,
      async (record, signal) => {
        const result = await this.syncRefund(
          { refundId: record.refundId ?? undefined, clientReferenceId: record.clientReferenceId, current: record.current },
          { signal },
        );
        return result.refund === null ? null : (result as RefundSync);
      },
      input,
      settings,
      this.config.now,
    );
    this.logReport("refunds", report);
    return report;
  }

  /**
   * Requests a refund. Safe to call again with the same clientReferenceId:
   * the refund is looked up by reference BEFORE anything is created, and again
   * after an ambiguous failure, so one reference never becomes two refunds,
   * whether or not Pivot itself rejects a repeated reference (its docs do not
   * say). An existing refund is returned whatever its status: a reference
   * names one refund attempt, so retry a failed refund under a new reference.
   * Calls for the same reference must not run concurrently (serialise them,
   * e.g. with a lock per payment).
   */
  async createRefund(input: CreateRefundInput, options: CallOptions = {}): Promise<CreateRefundResult> {
    const built = buildCreateRefundRequest(input);
    const ref = input.clientReferenceId;
    const check = (refund: Refund): Refund => {
      const sameTarget =
        refund.clientReferenceId === ref &&
        (input.paymentSessionId === undefined || refund.paymentSessionId === input.paymentSessionId) &&
        (input.chargeId === undefined || refund.chargeId === input.chargeId);
      if (!sameTarget) throw new PivotConflictError(`Refund ${refund.id} does not match clientReferenceId ${ref} and its payment`);
      if (built.amountMinor !== undefined) {
        const wanted: Money = { value: fromMinorUnits(built.amountMinor, built.currency), currency: built.currency };
        if (!refund.amount || !moneyEquals(refund.amount, wanted)) {
          throw new PivotConflictError(`Refund ${refund.id} for ${ref} is not for ${wanted.currency} ${wanted.value}`);
        }
      } else {
        // A full refund must say so, or refund exactly what was captured.
        const full = refund.isFullAmount === true || (refund.isFullAmount == null && refund.amount != null && refund.capturedAmount != null && moneyEquals(refund.amount, refund.capturedAmount));
        if (!full) throw new PivotConflictError(`Refund ${refund.id} for ${ref} is not a full refund, a full refund was requested`);
      }
      return refund;
    };
    // Nothing is sent if the lookup fails: a GET, so mayHaveSucceeded stays false.
    const prior = await this.findRefundByClientReferenceId(ref, options);
    if (prior) {
      this.log("info", "pivot refund already exists for this reference; not creating another", { clientReferenceId: ref, refundId: prior.id, status: prior.status });
      return { refund: check(prior), recovered: true };
    }
    try {
      const response = await this.transport.send({
        operation: "refunds.create",
        method: "POST",
        path: "/v1/refunds",
        body: built.body,
        idempotencyKey: built.idempotencyKey ?? deriveIdempotencyKey("refunds.create", ref),
        auth: "token",
        signal: options.signal,
      });
      return { refund: check(parseRefund(response.data, true)), recovered: false };
    } catch (error) {
      if (!worthLookingUp(error)) throw error;
      let existing: Refund | null;
      try {
        existing = await this.findRefundByClientReferenceId(ref, options);
      } catch (lookupError) {
        if (lookupError instanceof PivotConflictError) throw lookupError;
        throw new PivotAmbiguousOutcomeError("refunds.create", ref, error, lookupError);
      }
      if (!existing) throw error;
      this.log("warn", "pivot refund recovered by lookup", { clientReferenceId: ref, refundId: existing.id, cause: (error as Error).name });
      return { refund: check(existing), recovered: true };
    }
  }

  async getRefund(refundId: string, options: CallOptions = {}): Promise<Refund> {
    const id = validateResourceId(refundId, "refundId");
    const response = await this.transport.send({
      operation: "refunds.get",
      method: "GET",
      path: `/v1/refunds/${encodeURIComponent(id)}`,
      auth: "token",
      signal: options.signal,
    });
    const refund = parseRefund(response.data);
    if (refund.id !== id) throw new PivotConflictError(`Asked for refund ${id} but Pivot returned ${refund.id}`);
    return refund;
  }

  /** The refund for one of your references, or null. */
  async findRefundByClientReferenceId(clientReferenceId: string, options: CallOptions = {}): Promise<Refund | null> {
    const ref = validateClientReferenceId(clientReferenceId);
    const response = await this.transport.send({
      operation: "refunds.findByClientReferenceId",
      method: "GET",
      path: "/v1/refunds",
      query: { clientReferenceId: ref },
      auth: "token",
      signal: options.signal,
    });
    const items = parseRefundList(response.data);
    return exactlyOne(items, ref, parsePagination(response.pagination, items.length), "refunds");
  }

  async listRefunds(input?: ListInput, options: CallOptions = {}): Promise<Page<Refund>> {
    const query = validateList(input);
    const response = await this.transport.send({ operation: "refunds.list", method: "GET", path: "/v1/refunds", query, auth: "token", signal: options.signal });
    const items = parseRefundList(response.data);
    return { items, pagination: parsePagination(response.pagination, items.length) };
  }

  // --------------------------------------------------------------- callbacks

  private callbackKey(): string {
    if (this.config.callbackApiKey === undefined) throw new PivotConfigError("callbackApiKey is required to verify callbacks");
    return this.config.callbackApiKey;
  }

  /** Checks X-API-Key and parses the body. Does not call Pivot. */
  verifyCallback(input: CallbackInput): VerifiedCallback {
    return verifyCallback(input, this.callbackKey());
  }

  /**
   * Verifies a callback, then fetches the payment or refund from the API and
   * returns that authoritative copy. Act on the returned state, never on the
   * callback body alone: anyone can POST to your callback URL.
   */
  async handleCallback(input: CallbackInput, options: CallOptions = {}): Promise<ConfirmedCallback> {
    const callback = this.verifyCallback(input);
    if (callback.kind === "payment") {
      const session = await this.withCharges(await this.getPayment(callback.session.id, options), options);
      if (session.clientReferenceId !== callback.session.clientReferenceId) {
        throw new PivotConflictError(`Callback session ${callback.session.id} does not match the session Pivot returned`);
      }
      return { kind: "payment", event: callback.event, session, state: paymentState(session) };
    }
    if (callback.kind === "refund") {
      const refund = await this.getRefund(callback.refund.id, options);
      if (refund.clientReferenceId !== callback.refund.clientReferenceId) {
        throw new PivotConflictError(`Callback refund ${callback.refund.id} does not match the refund Pivot returned`);
      }
      return { kind: "refund", event: callback.event, refund, state: refundState(refund) };
    }
    return callback;
  }
}
