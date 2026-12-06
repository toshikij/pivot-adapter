import { describe, expect, it, vi } from "vitest";
import type { PaymentRecord, PaymentSync, RefundRecord, RefundSync } from "../src/client.js";
import { PivotNetworkError, PivotValidationError } from "../src/errors.js";
import type { ReconcileReport } from "../src/reconcile.js";
import {
  assertPaymentOutcome,
  assertRefundOutcome,
  decidePaymentTransition,
  decideRefundTransition,
  planRefundSync,
  REFUND_OUTCOMES,
  type PaymentOutcome,
  type RefundOutcome,
} from "../src/status.js";
import { parseRefund } from "../src/schemas.js";
import { fakeClient, paymentInput, recordingLogger, refundData, uniqueRef } from "./helpers.js";

const tick = () => new Promise((r) => setTimeout(r, 1));

/** What an app's payments table looks like, with a real compare-and-set. */
function appDb() {
  const rows = new Map<string, { status: PaymentOutcome; fulfilled: number }>();
  const apply = vi.fn(async (record: PaymentRecord, sync: PaymentSync) => {
    await tick();
    const row = rows.get(record.clientReferenceId);
    if (!row || row.status !== record.current) return false;
    row.status = sync.plan.decision.next;
    if (sync.plan.shouldFulfil) row.fulfilled += 1;
    return true;
  });
  return { rows, apply };
}

async function createdPayment(client: ReturnType<typeof fakeClient>["client"], amount = 49000) {
  const input = paymentInput({ amount, orderInformation: { productDetails: [{ type: "DIGITAL", name: "x", quantity: 1, price: amount }] } });
  const { session } = await client.createPayment(input);
  return { ref: input.clientReferenceId, session };
}

const emptyReport = (overrides: Partial<ReconcileReport> = {}): ReconcileReport => ({
  checked: 0,
  changed: 0,
  raced: 0,
  unchanged: 0,
  notFound: 0,
  needsAttention: 0,
  failed: [],
  stopped: "completed",
  sourceError: undefined,
  ...overrides,
});

describe("assertPaymentOutcome / assertRefundOutcome", () => {
  it.each(["pending", "paid", "expired", "cancelled", "failed"])("accepts payment outcome %s", (value) => {
    expect(() => assertPaymentOutcome(value)).not.toThrow();
  });
  it.each(REFUND_OUTCOMES)("accepts refund outcome %s", (value) => {
    expect(() => assertRefundOutcome(value)).not.toThrow();
  });
  it.each(["PAID", "Paid", " paid", "succeeded", "", null, undefined, 1, {}, ["paid"]])("refuses payment outcome %j", (value) => {
    expect(() => assertPaymentOutcome(value, "status")).toThrow(PivotValidationError);
    try {
      assertPaymentOutcome(value, "status");
    } catch (error) {
      expect((error as PivotValidationError).issues[0]?.field).toBe("status");
    }
  });
  it.each(["SUCCESS", "paid", "Succeeded", "", null, 0n])("refuses refund outcome %s", (value) => {
    expect(() => assertRefundOutcome(value)).toThrow(/current: must be one of pending, succeeded, failed, cancelled/);
  });
  it("guards the transition rules against a misspelt stored state", () => {
    // Without the guard "PAID" would fall through to late_payment.
    expect(() => decidePaymentTransition("PAID" as never, "paid")).toThrow(PivotValidationError);
    expect(() => decidePaymentTransition("pending", "PAID" as never)).toThrow(/observed/);
    expect(() => decideRefundTransition("SUCCESS" as never, "succeeded")).toThrow(PivotValidationError);
    expect(() => decideRefundTransition("pending", "done" as never)).toThrow(/observed/);
  });
});

describe("planRefundSync", () => {
  const refund = (status: string, ref = "refund-1") => parseRefund(refundData({ status, clientReferenceId: ref }));
  const observedOf: Record<string, RefundOutcome> = { PENDING: "pending", WAITING_BANK_TRANSFER: "pending", SUCCESS: "succeeded", FAILED: "failed", CANCELLED: "cancelled" };

  for (const current of REFUND_OUTCOMES) {
    for (const [status, observed] of Object.entries(observedOf)) {
      it(`${current} + ${status}`, () => {
        const plan = planRefundSync(current, refund(status), { clientReferenceId: "refund-1" });
        const decision = decideRefundTransition(current, observed);
        expect(plan).toEqual({
          observed,
          decision,
          mismatch: null,
          needsAttention: decision.action === "conflict" || (current !== "pending" && decision.next !== current),
          knownStatus: true,
        });
      });
    }
  }

  it("flags a failed refund that Pivot now reports as succeeded", () => {
    expect(planRefundSync("failed", refund("SUCCESS"), { clientReferenceId: "refund-1" })).toMatchObject({
      decision: { action: "apply", next: "succeeded" },
      needsAttention: true,
    });
  });

  it("never moves state on another reference's refund", () => {
    expect(planRefundSync("pending", refund("SUCCESS", "other"), { clientReferenceId: "refund-1" })).toEqual({
      observed: "succeeded",
      decision: { action: "conflict", next: "pending" },
      mismatch: "reference_mismatch",
      needsAttention: true,
      knownStatus: true,
    });
  });

  it("treats an unknown status as pending that needs attention", () => {
    expect(planRefundSync("pending", refund("ON_HOLD"), { clientReferenceId: "refund-1" })).toMatchObject({
      observed: "pending",
      decision: { action: "noop" },
      needsAttention: true,
      knownStatus: false,
    });
  });

  it("refuses an invalid current state", () => {
    expect(() => planRefundSync("SUCCESS" as never, refund("SUCCESS"), { clientReferenceId: "refund-1" })).toThrow(PivotValidationError);
  });
});

describe("syncPayment / syncRefund input checks", () => {
  it("refuses a misspelt current state before calling Pivot", async () => {
    const { client, fake } = fakeClient();
    await expect(client.syncPayment({ clientReferenceId: "order-1", current: "PAID" as never, amount: 1 })).rejects.toThrow(PivotValidationError);
    await expect(client.syncRefund({ clientReferenceId: "refund-1", current: "SUCCESS" as never })).rejects.toThrow(PivotValidationError);
    await expect(client.syncRefund({ clientReferenceId: "bad ref", current: "pending" })).rejects.toThrow(PivotValidationError);
    expect(fake.requests).toHaveLength(0);
  });

  it("syncs a refund by id and by reference, and reports one that does not exist", async () => {
    const { client, fake } = fakeClient();
    const { session } = await createdPayment(client);
    fake.pay(session.id);
    const refundRef = uniqueRef("refund");
    const { refund } = await client.createRefund({ clientReferenceId: refundRef, paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" });
    fake.setRefundStatus(refund.id, "SUCCESS");

    const byRef = await client.syncRefund({ clientReferenceId: refundRef, current: "pending" });
    expect(byRef.plan).toMatchObject({ observed: "succeeded", decision: { action: "apply", next: "succeeded" }, needsAttention: false });
    const byId = await client.syncRefund({ refundId: refund.id, clientReferenceId: refundRef, current: "succeeded" });
    expect(byId.plan?.decision.action).toBe("noop");
    expect(await client.syncRefund({ clientReferenceId: uniqueRef("refund"), current: "pending" })).toEqual({ refund: null, plan: null });
  });

  it("flags a refund id that belongs to another reference", async () => {
    const { client, fake } = fakeClient();
    const { session } = await createdPayment(client);
    fake.pay(session.id);
    const { refund } = await client.createRefund({ clientReferenceId: uniqueRef("refund"), paymentSessionId: session.id, reason: "DUPLICATE" });
    const { plan } = await client.syncRefund({ refundId: refund.id, clientReferenceId: "someone-else", current: "pending" });
    expect(plan).toMatchObject({ mismatch: "reference_mismatch", decision: { action: "conflict", next: "pending" } });
  });
});

describe("reconcilePayments: input validation", () => {
  const apply = async () => true;
  it.each([
    ["null input", null, "input"],
    ["missing payments", { apply }, "payments"],
    ["string payments", { payments: "abc", apply }, "payments"],
    ["object payments", { payments: { 0: {} }, apply }, "payments"],
    ["missing apply", { payments: [] }, "apply"],
    ["apply not a function", { payments: [], apply: true }, "apply"],
    ["onAttention not a function", { payments: [], apply, onAttention: "x" }, "onAttention"],
    ["onNotFound not a function", { payments: [], apply, onNotFound: 1 }, "onNotFound"],
    ["concurrency 0", { payments: [], apply, concurrency: 0 }, "concurrency"],
    ["concurrency 33", { payments: [], apply, concurrency: 33 }, "concurrency"],
    ["concurrency 1.5", { payments: [], apply, concurrency: 1.5 }, "concurrency"],
    ["concurrency string", { payments: [], apply, concurrency: "4" }, "concurrency"],
    ["concurrency NaN", { payments: [], apply, concurrency: Number.NaN }, "concurrency"],
    ["timeBudgetMs 0", { payments: [], apply, timeBudgetMs: 0 }, "timeBudgetMs"],
    ["timeBudgetMs over a day", { payments: [], apply, timeBudgetMs: 86_400_001 }, "timeBudgetMs"],
    ["timeBudgetMs fractional", { payments: [], apply, timeBudgetMs: 1.5 }, "timeBudgetMs"],
    ["timeBudgetMs string", { payments: [], apply, timeBudgetMs: "100" }, "timeBudgetMs"],
    ["signal not an AbortSignal", { payments: [], apply, signal: {} }, "signal"],
  ])("rejects %s before reading anything", async (_, input, field) => {
    const { client, fake } = fakeClient();
    const error = await client.reconcilePayments(input as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotValidationError);
    expect((error as PivotValidationError).issues[0]?.field).toBe(field);
    expect(fake.requests).toHaveLength(0);
  });

  it("accepts the boundaries", async () => {
    const { client } = fakeClient();
    for (const extra of [{ concurrency: 1 }, { concurrency: 32 }, { timeBudgetMs: 1 }, { timeBudgetMs: 86_400_000 }, { signal: new AbortController().signal }]) {
      expect(await client.reconcilePayments({ payments: [], apply, ...extra })).toEqual(emptyReport());
    }
  });

  it("rejects the same way for refunds", async () => {
    const { client } = fakeClient();
    await expect(client.reconcileRefunds({ refunds: "x", apply } as never)).rejects.toThrow(/refunds: must be an array/);
    await expect(client.reconcileRefunds(null as never)).rejects.toThrow(PivotValidationError);
    expect(await client.reconcileRefunds({ refunds: [], apply })).toEqual(emptyReport());
  });
});

describe("reconcilePayments", () => {
  it("brings every kind of record in line with Pivot and fulfils paid ones exactly once", async () => {
    const { client, fake } = fakeClient();
    const db = appDb();
    const paid = await createdPayment(client);
    const waiting = await createdPayment(client);
    const expired = await createdPayment(client);
    const failed = await createdPayment(client);
    fake.pay(paid.session.id);
    fake.expire(expired.session.id);
    fake.fail(failed.session.id);
    const neverCreated = uniqueRef();
    const records: PaymentRecord[] = [paid, waiting, expired, failed].map(({ ref }) => ({ clientReferenceId: ref, current: "pending", amount: 49000 }));
    records.push({ clientReferenceId: neverCreated, current: "pending", amount: 49000 });
    for (const r of records) db.rows.set(r.clientReferenceId, { status: "pending", fulfilled: 0 });
    const notFound: string[] = [];

    const report = await client.reconcilePayments({ payments: records, apply: db.apply, onNotFound: (r) => void notFound.push(r.clientReferenceId) });

    expect(report).toEqual(emptyReport({ checked: 5, changed: 3, unchanged: 1, notFound: 1 }));
    expect(notFound).toEqual([neverCreated]);
    expect(db.rows.get(paid.ref)).toEqual({ status: "paid", fulfilled: 1 });
    expect(db.rows.get(waiting.ref)).toEqual({ status: "pending", fulfilled: 0 });
    expect(db.rows.get(expired.ref)).toEqual({ status: "expired", fulfilled: 0 });
    expect(db.rows.get(failed.ref)).toEqual({ status: "failed", fulfilled: 0 });
    // apply is only asked for real changes.
    expect(db.apply).toHaveBeenCalledTimes(3);

    // A second run changes nothing and fulfils nothing again.
    const again = await client.reconcilePayments({
      payments: records.map((r) => ({ ...r, current: db.rows.get(r.clientReferenceId)!.status })),
      apply: db.apply,
    });
    expect(again).toEqual(emptyReport({ checked: 5, unchanged: 4, notFound: 1 }));
    expect(db.rows.get(paid.ref)?.fulfilled).toBe(1);
  });

  it("uses the stored session id when there is one, and passes extra fields through to the hooks", async () => {
    const { client, fake } = fakeClient();
    const { ref, session } = await createdPayment(client);
    fake.pay(session.id);
    const seen: unknown[] = [];
    const before = fake.requests.length;
    await client.reconcilePayments({
      payments: [{ clientReferenceId: ref, paymentSessionId: session.id, current: "pending" as const, amount: "49000", currency: "IDR", orderId: 42 }],
      apply: (record, sync) => {
        seen.push(record.orderId, sync.session.id, sync.plan.shouldFulfil);
        return true;
      },
    });
    expect(seen).toEqual([42, session.id, true]);
    expect(fake.requests.slice(before).map((r) => r.path)).toEqual([`/v2/payments/${session.id}`]);
  });

  it("counts a lost compare-and-set as raced, and duplicates fulfil once", async () => {
    const { client, fake } = fakeClient();
    const db = appDb();
    const { ref, session } = await createdPayment(client);
    fake.pay(session.id);
    db.rows.set(ref, { status: "pending", fulfilled: 0 });
    const record: PaymentRecord = { clientReferenceId: ref, current: "pending", amount: 49000 };
    const report = await client.reconcilePayments({ payments: [record, record, record], apply: db.apply, concurrency: 3 });
    expect(report).toMatchObject({ checked: 3, changed: 1, raced: 2, failed: [] });
    expect(db.rows.get(ref)).toEqual({ status: "paid", fulfilled: 1 });
  });

  it("records apply failures and bad return values, and carries on", async () => {
    const { client, fake } = fakeClient();
    const a = await createdPayment(client);
    const b = await createdPayment(client);
    const c = await createdPayment(client);
    for (const p of [a, b, c]) fake.pay(p.session.id);
    const boom = new Error("db down");
    const report = await client.reconcilePayments({
      payments: [a, b, c].map(({ ref }) => ({ clientReferenceId: ref, current: "pending" as const, amount: 49000 })),
      apply: (record) => {
        if (record.clientReferenceId === a.ref) throw boom;
        if (record.clientReferenceId === b.ref) return undefined as never;
        return true;
      },
      concurrency: 1,
    });
    expect(report.changed).toBe(1);
    expect(report.failed).toEqual([
      { clientReferenceId: a.ref, stage: "apply", error: boom },
      { clientReferenceId: b.ref, stage: "apply", error: expect.any(TypeError) },
    ]);
  });

  it("alerts on mismatches and late payments, after applying", async () => {
    const { client, fake } = fakeClient();
    const wrongAmount = await createdPayment(client, 49000);
    const late = await createdPayment(client);
    fake.pay(wrongAmount.session.id);
    fake.pay(late.session.id);
    const order: string[] = [];
    const report = await client.reconcilePayments({
      payments: [
        { clientReferenceId: wrongAmount.ref, current: "pending", amount: 50000 },
        { clientReferenceId: late.ref, current: "expired", amount: 49000 },
      ],
      apply: (record, sync) => {
        order.push(`apply ${record.clientReferenceId} ${sync.plan.decision.action}`);
        return true;
      },
      onAttention: (record, sync) => {
        order.push(`attention ${record.clientReferenceId} ${sync.plan.mismatch ?? sync.plan.decision.action}`);
      },
      concurrency: 1,
    });
    expect(order).toEqual([`attention ${wrongAmount.ref} amount_mismatch`, `apply ${late.ref} late_payment`, `attention ${late.ref} late_payment`]);
    expect(report).toMatchObject({ checked: 2, changed: 1, unchanged: 1, needsAttention: 2, failed: [] });
  });

  it("records failing onAttention and onNotFound hooks", async () => {
    const { client, fake } = fakeClient();
    const { ref, session } = await createdPayment(client);
    fake.pay(session.id);
    const missing = uniqueRef();
    const report = await client.reconcilePayments({
      payments: [
        { clientReferenceId: ref, current: "pending", amount: 1 },
        { clientReferenceId: missing, current: "pending", amount: 1 },
      ],
      apply: () => true,
      onAttention: () => Promise.reject(new Error("pager down")),
      onNotFound: () => {
        throw new Error("cannot mark");
      },
    });
    expect(report.failed.map((f) => [f.clientReferenceId, f.stage])).toEqual(
      expect.arrayContaining([
        [ref, "attention"],
        [missing, "not_found"],
      ]),
    );
    expect(report).toMatchObject({ checked: 2, unchanged: 1, notFound: 1, needsAttention: 1 });
  });

  it("records sync failures, including invalid records, without stopping", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const ok = await createdPayment(client);
    const down = await createdPayment(client);
    fake.pay(ok.session.id);
    fake.inject({ method: "GET", path: `/v2/payments/${down.session.id}`, fault: { kind: "network-before" } });
    const report = await client.reconcilePayments({
      payments: [
        null,
        { current: "pending", amount: 1 },
        { clientReferenceId: "x", current: "PAID", amount: 1 },
        { clientReferenceId: "y", current: "pending", amount: -1 },
        { clientReferenceId: down.ref, paymentSessionId: down.session.id, current: "pending", amount: 49000 },
        { clientReferenceId: ok.ref, current: "pending", amount: 49000 },
      ] as never as PaymentRecord[],
      apply: () => true,
    });
    expect(report.changed).toBe(1);
    expect(report.checked).toBe(6);
    expect(report.failed.map((f) => [f.clientReferenceId, f.stage, (f.error as Error).constructor])).toEqual([
      ["(invalid record)", "sync", TypeError],
      ["(invalid record)", "sync", PivotValidationError],
      ["x", "sync", PivotValidationError],
      ["y", "sync", PivotValidationError],
      [down.ref, "sync", PivotNetworkError],
    ]);
  });

  it("never runs more than `concurrency` records at once, and does use that many", async () => {
    const { client } = fakeClient();
    const refs = Array.from({ length: 9 }, () => uniqueRef());
    let active = 0;
    let peak = 0;
    const run = async (concurrency?: number) => {
      peak = 0;
      await client.reconcilePayments({
        payments: refs.map((ref) => ({ clientReferenceId: ref, current: "pending" as const, amount: 1 })),
        apply: () => true,
        onNotFound: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await tick();
          active -= 1;
        },
        ...(concurrency === undefined ? {} : { concurrency }),
      });
      return peak;
    };
    expect(await run(1)).toBe(1);
    expect(await run(3)).toBe(3);
    expect(await run()).toBe(4);
    expect(await run(32)).toBe(9);
  });

  it("reads an async source one record at a time and closes it when stopping early", async () => {
    const { client } = fakeClient();
    let pending = false;
    let served = 0;
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    const controller = new AbortController();
    const source: AsyncIterable<PaymentRecord> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (pending) throw new Error("next() called while another next() was pending");
          pending = true;
          await tick();
          pending = false;
          served += 1;
          return { done: false, value: { clientReferenceId: uniqueRef(), current: "pending", amount: 1 } };
        },
        return: returned,
      }),
    };
    const report = await client.reconcilePayments({
      payments: source,
      apply: () => true,
      onNotFound: () => {
        if (served >= 6) controller.abort();
      },
      concurrency: 4,
      signal: controller.signal,
    });
    expect(report.stopped).toBe("aborted");
    expect(report.sourceError).toBeUndefined();
    expect(report.checked).toBe(served);
    expect(report.notFound + report.failed.length).toBe(served);
    expect(returned).toHaveBeenCalledTimes(1);
  });

  it("takes nothing when already aborted, and tolerates a source whose return() throws", async () => {
    const { client } = fakeClient();
    const controller = new AbortController();
    controller.abort();
    const next = vi.fn();
    const source = {
      [Symbol.iterator]: () => ({
        next,
        return: () => {
          throw new Error("cursor already closed");
        },
      }),
    } as unknown as Iterable<PaymentRecord>;
    expect(await client.reconcilePayments({ payments: source, apply: () => true, signal: controller.signal })).toEqual(emptyReport({ stopped: "aborted" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("stops at a source error, keeping what it already did", async () => {
    const { client, fake } = fakeClient();
    const { ref, session } = await createdPayment(client);
    fake.pay(session.id);
    const broken = new Error("cursor lost");
    function* rows(): Generator<PaymentRecord> {
      yield { clientReferenceId: ref, current: "pending", amount: 49000 };
      throw broken;
    }
    const report = await client.reconcilePayments({ payments: rows(), apply: () => true, concurrency: 1 });
    expect(report).toEqual(emptyReport({ checked: 1, changed: 1, stopped: "source_error", sourceError: broken }));
  });

  it("stops taking records when the time budget runs out", async () => {
    let now = 1_000_000;
    const { client } = fakeClient({ overrides: { now: () => now } });
    const records = Array.from({ length: 5 }, () => ({ clientReferenceId: uniqueRef(), current: "pending" as const, amount: 1 }));
    const report = await client.reconcilePayments({
      payments: records,
      apply: () => true,
      onNotFound: () => {
        now += 1000;
      },
      timeBudgetMs: 1500,
      concurrency: 1,
    });
    expect(report).toEqual(emptyReport({ checked: 2, notFound: 2, stopped: "time_budget" }));
  });

  it("aborts in-flight Pivot calls through the signal", async () => {
    const { client, fake } = fakeClient();
    const { ref } = await createdPayment(client);
    fake.inject({ method: "GET", fault: { kind: "hang" } });
    const controller = new AbortController();
    const running = client.reconcilePayments({ payments: [{ clientReferenceId: ref, current: "pending", amount: 49000 }], apply: () => true, signal: controller.signal });
    await tick();
    controller.abort();
    const report = await running;
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.stage).toBe("sync");
  });

  it("logs a summary: info when clean, warn when anything failed or stopped early", async () => {
    const { logger, entries } = recordingLogger();
    const { client } = fakeClient({ overrides: { logger } });
    await client.reconcilePayments({ payments: [], apply: () => true });
    await client.reconcilePayments({ payments: [{ clientReferenceId: "bad ref", current: "pending", amount: 1 }], apply: () => true });
    const summaries = entries.filter((e) => e.message === "pivot reconciliation finished");
    expect(summaries).toEqual([
      { level: "info", message: "pivot reconciliation finished", fields: { kind: "payments", checked: 0, changed: 0, raced: 0, unchanged: 0, notFound: 0, needsAttention: 0, failed: 0, stopped: "completed" } },
      { level: "warn", message: "pivot reconciliation finished", fields: expect.objectContaining({ checked: 1, failed: 1 }) },
    ]);
  });
});

describe("reconcileRefunds", () => {
  it("syncs refunds by reference and by id", async () => {
    const { client, fake } = fakeClient();
    const { session } = await createdPayment(client);
    fake.pay(session.id);
    const r1 = uniqueRef("refund");
    const r2 = uniqueRef("refund");
    const { refund: first } = await client.createRefund({ clientReferenceId: r1, paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER", amount: 1000 });
    const { refund: second } = await client.createRefund({ clientReferenceId: r2, paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER", amount: 2000 });
    fake.setRefundStatus(first.id, "SUCCESS");
    fake.setRefundStatus(second.id, "FAILED");
    const missing = uniqueRef("refund");
    const applied: [string, RefundSync["plan"]["decision"]][] = [];
    const records: RefundRecord[] = [
      { clientReferenceId: r1, current: "pending" },
      { clientReferenceId: r2, refundId: second.id, current: "pending" },
      { clientReferenceId: missing, refundId: null, current: "pending" },
    ];
    const report = await client.reconcileRefunds({
      refunds: records,
      apply: (record, sync) => {
        applied.push([record.clientReferenceId, sync.plan.decision]);
        return true;
      },
      concurrency: 1,
    });
    expect(report).toEqual(emptyReport({ checked: 3, changed: 2, notFound: 1 }));
    expect(applied).toEqual([
      [r1, { action: "apply", next: "succeeded" }],
      [r2, { action: "apply", next: "failed" }],
    ]);
  });
});
