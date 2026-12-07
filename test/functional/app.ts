/**
 * A tiny in-memory app that integrates pivot-adapter exactly as the README
 * tells every app to: rows stored before calling Pivot, a compare-and-set
 * apply that fulfils in the same "transaction", a webhook endpoint, and a
 * reconciliation job. The functional tests drive it end to end.
 */
import {
  PivotCallbackError,
  type PaymentOutcome,
  type PaymentRecord,
  type PaymentSync,
  type PivotClient,
  type RefundOutcome,
  type RefundRecord,
  type RefundSync,
} from "pivot-adapter";

export interface OrderRow {
  id: string;
  amount: number;
  currency: string;
  paymentStatus: PaymentOutcome;
  pivotSessionId: string | null;
}

export interface RefundRow {
  id: string;
  orderId: string;
  status: RefundOutcome;
  pivotRefundId: string | null;
}

export class ShopApp {
  readonly orders = new Map<string, OrderRow>();
  readonly refunds = new Map<string, RefundRow>();
  /** Order id -> how many times access was granted. Must never exceed 1. */
  readonly fulfilled = new Map<string, number>();
  readonly alerts: { ref: string; reason: string }[] = [];
  private seq = 0;

  constructor(readonly pivot: PivotClient) {}

  // ----------------------------------------------------------- checkout

  /** README checklist step 1: store the row first, then call Pivot, then save the session id. */
  async checkout(amount: number): Promise<{ orderId: string; paymentUrl: string | null }> {
    const id = `order-${++this.seq}-${Math.random().toString(36).slice(2, 8)}`;
    this.orders.set(id, { id, amount, currency: "IDR", paymentStatus: "pending", pivotSessionId: null });
    const { session } = await this.pivot.createPayment({
      clientReferenceId: id,
      amount,
      redirectUrl: {
        successReturnUrl: `https://shop.example/orders/${id}`,
        failureReturnUrl: `https://shop.example/orders/${id}?failed=1`,
        expirationReturnUrl: `https://shop.example/orders/${id}?expired=1`,
      },
      customer: { givenName: "Rina", email: "rina@example.com" },
      orderInformation: { productDetails: [{ type: "DIGITAL", name: "Tryout package", quantity: 1, price: amount }] },
    });
    this.row(id).pivotSessionId = session.id;
    return { orderId: id, paymentUrl: session.paymentUrl ?? null };
  }

  row(id: string): OrderRow {
    const row = this.orders.get(id);
    if (!row) throw new Error(`no order ${id}`);
    return row;
  }

  toRecord = (order: OrderRow) => ({
    clientReferenceId: order.id,
    paymentSessionId: order.pivotSessionId ?? undefined,
    current: order.paymentStatus,
    amount: order.amount,
    currency: order.currency,
    order,
  });

  /** The compare-and-set write; fulfilment in the same "transaction". */
  applyPayment = async (record: PaymentRecord, { plan }: PaymentSync): Promise<boolean> => {
    const row = this.row(record.clientReferenceId);
    if (row.paymentStatus !== record.current) return false;
    row.paymentStatus = plan.decision.next;
    if (plan.shouldFulfil) this.fulfilled.set(row.id, (this.fulfilled.get(row.id) ?? 0) + 1);
    return true;
  };

  alertPayment = async (record: PaymentRecord, { plan }: PaymentSync): Promise<void> => {
    this.alerts.push({ ref: record.clientReferenceId, reason: plan.mismatch ?? plan.decision.action });
  };

  async syncOrder(orderId: string): Promise<void> {
    const record = this.toRecord(this.row(orderId));
    const { session, plan } = await this.pivot.syncPayment(record);
    if (!session || !plan) return;
    if (plan.decision.next !== record.current) await this.applyPayment(record, { session, plan });
    if (plan.needsAttention) await this.alertPayment(record, { session, plan });
  }

  // ----------------------------------------------------------- refunds

  async refund(orderId: string, amount?: number): Promise<RefundRow> {
    const order = this.row(orderId);
    const id = `refund-${++this.seq}`;
    const row: RefundRow = { id, orderId, status: "pending", pivotRefundId: null };
    this.refunds.set(id, row);
    const { refund } = await this.pivot.createRefund({
      clientReferenceId: id,
      paymentSessionId: order.pivotSessionId ?? undefined,
      reason: "REQUESTED_BY_CUSTOMER",
      ...(amount === undefined ? {} : { amount }),
    });
    row.pivotRefundId = refund.id;
    return row;
  }

  toRefundRecord = (row: RefundRow) => ({ clientReferenceId: row.id, refundId: row.pivotRefundId ?? undefined, current: row.status });

  applyRefund = async (record: RefundRecord, { plan }: RefundSync): Promise<boolean> => {
    const row = this.refunds.get(record.clientReferenceId);
    if (!row || row.status !== record.current) return false;
    row.status = plan.decision.next;
    return true;
  };

  alertRefund = async (record: RefundRecord, { plan }: RefundSync): Promise<void> => {
    this.alerts.push({ ref: record.clientReferenceId, reason: plan.mismatch ?? plan.decision.action });
  };

  async syncRefundRow(refundRowId: string): Promise<void> {
    const row = this.refunds.get(refundRowId);
    if (!row) throw new Error(`no refund ${refundRowId}`);
    const record = this.toRefundRecord(row);
    const { refund, plan } = await this.pivot.syncRefund(record);
    if (!refund || !plan) return;
    if (plan.decision.next !== record.current) await this.applyRefund(record, { refund, plan });
    if (plan.needsAttention) await this.alertRefund(record, { refund, plan });
  }

  // ----------------------------------------------------------- webhook

  /** The webhook endpoint: returns the HTTP status the app would answer. */
  async webhook(request: { headers: Record<string, string>; body: string }): Promise<number> {
    try {
      const event = await this.pivot.handleCallback(request);
      if (event.kind === "payment") await this.syncOrder(event.session.clientReferenceId);
      if (event.kind === "refund") await this.syncRefundRow(event.refund.clientReferenceId);
      return 200;
    } catch (error) {
      if (error instanceof PivotCallbackError) return error.httpStatus;
      return 500;
    }
  }

  // ----------------------------------------------------------- reconciliation

  /** The scheduled job, scanning pending rows and recently closed ones. */
  async reconcile() {
    const payments = [...this.orders.values()].map(this.toRecord);
    const paymentReport = await this.pivot.reconcilePayments({
      payments,
      apply: this.applyPayment,
      onAttention: this.alertPayment,
      onNotFound: async (record) => {
        const row = this.row(record.clientReferenceId);
        if (row.paymentStatus === "pending") row.paymentStatus = "expired";
      },
      concurrency: 4,
    });
    const refundReport = await this.pivot.reconcileRefunds({
      refunds: [...this.refunds.values()].map(this.toRefundRecord),
      apply: this.applyRefund,
      onAttention: this.alertRefund,
    });
    return { paymentReport, refundReport };
  }
}
