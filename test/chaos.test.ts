import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PivotError } from "../src/errors.js";
import { parsePaymentSession, type PaymentSession } from "../src/schemas.js";
import { planPaymentSync, type PaymentOutcome } from "../src/status.js";
import { randomIdempotencyKey } from "../src/idempotency.js";
import { FakePivot, type Fault, type FaultRule } from "../src/testing/fake-pivot.js";
import { chargeData, fakeClient, paymentInput, sessionData, uniqueRef } from "./helpers.js";

/**
 * Chaos tests: random sequences of failures (dropped connections before and
 * after Pivot processed the request, timeouts, 5xx with and without
 * processing, 429, garbled bodies, auth failures) thrown at the real client
 * talking to the fake Pivot. After every call the money invariants must hold:
 *
 *  - never more than one payment session / refund per clientReferenceId;
 *  - an error that says mayHaveSucceeded = false really did not change anything;
 *  - a successful result is the resource Pivot actually holds;
 *  - once the faults stop, retrying with the same reference converges.
 */

const RUNS = Number(process.env.CHAOS_RUNS ?? 60);

const processedFault: fc.Arbitrary<Fault> = fc.oneof(
  fc.constant<Fault>({ kind: "network-before" }),
  fc.constant<Fault>({ kind: "network-after" }),
  fc.constant<Fault>({ kind: "garbled" }),
  fc.record({ kind: fc.constant("status" as const), status: fc.constantFrom(408, 429, 500, 502, 503, 504), process: fc.boolean() }),
  // Auth and validation failures happen before Pivot processes anything.
  fc.record({ kind: fc.constant("status" as const), status: fc.constantFrom(400, 401, 403, 404, 422) }),
  fc.record({ kind: fc.constant("hang" as const), process: fc.boolean() }),
);

const rules = (routes: [string, string | RegExp][]): fc.Arbitrary<FaultRule[]> =>
  fc.array(
    fc.record({
      route: fc.constantFrom(...routes),
      fault: processedFault,
      times: fc.integer({ min: 1, max: 3 }),
    }).map(({ route, fault, times }) => ({ method: route[0], path: route[1], fault, times })),
    { maxLength: 6 },
  );

const chaosClient = (maxRetries: number, uniqueRefundReferences = true) =>
  fakeClient({ fake: new FakePivot({ uniqueRefundReferences }), overrides: { retry: { maxRetries, baseDelayMs: 0, maxDelayMs: 0 }, timeoutMs: 5 } });

const TOKEN: [string, string] = ["POST", "/v1/access-token"];

describe("chaos: createPayment", () => {
  it("never creates two sessions, never lies about mayHaveSucceeded, and converges", async () => {
    await fc.assert(
      fc.asyncProperty(
        rules([["POST", "/v2/payments"], ["GET", "/v2/payments"], TOKEN]),
        fc.integer({ min: 0, max: 3 }),
        async (faults, maxRetries) => {
          const { client, fake } = chaosClient(maxRetries);
          for (const rule of faults) fake.inject(rule);
          const input = paymentInput();
          const ref = input.clientReferenceId;
          const sessionsFor = () => [...fake.sessions.values()].filter((s) => s.clientReferenceId === ref);

          let result: PaymentSession | undefined;
          for (let attempt = 0; attempt < 40 && !result; attempt++) {
            const before = sessionsFor().length;
            try {
              result = (await client.createPayment(input)).session;
            } catch (error) {
              expect(error).toBeInstanceOf(PivotError);
              if (!(error as PivotError).mayHaveSucceeded) expect(sessionsFor().length).toBe(before);
            }
            expect(sessionsFor().length).toBeLessThanOrEqual(1);
          }
          expect(result).toBeDefined();
          const stored = sessionsFor();
          expect(stored).toHaveLength(1);
          expect(result?.id).toBe(stored[0]?.id);
          expect(result?.amount).toEqual({ value: 49000, currency: "IDR" });
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe("chaos: createRefund", () => {
  it("never refunds twice, never lies about mayHaveSucceeded, and converges", async () => {
    await fc.assert(
      fc.asyncProperty(
        rules([["POST", "/v1/refunds"], ["GET", "/v1/refunds"], TOKEN]),
        fc.integer({ min: 0, max: 3 }),
        fc.option(fc.integer({ min: 1, max: 49000 }), { nil: undefined }),
        // Worst case for the reference: Pivot does not reject a repeated one (its docs do not
        // say it does), and every attempt uses a fresh X-REQUEST-ID (as after 24 h).
        fc.boolean(),
        fc.boolean(),
        async (faults, maxRetries, partial, uniqueRefundReferences, freshKeys) => {
          const { client, fake } = chaosClient(maxRetries, uniqueRefundReferences);
          const { session } = await client.createPayment(paymentInput());
          fake.pay(session.id);
          for (const rule of faults) fake.inject(rule);
          const ref = uniqueRef("refund");
          const refundsFor = () => [...fake.refunds.values()].filter((r) => r.clientReferenceId === ref);
          const input = { clientReferenceId: ref, paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" as const, ...(partial === undefined ? {} : { amount: partial }) };

          let done = false;
          for (let attempt = 0; attempt < 40 && !done; attempt++) {
            const before = refundsFor().length;
            try {
              const { refund } = await client.createRefund(freshKeys ? { ...input, idempotencyKey: randomIdempotencyKey() } : input);
              done = true;
              expect(refund.id).toBe(refundsFor()[0]?.id);
              expect(refund.amount).toEqual({ value: partial ?? 49000, currency: "IDR" });
            } catch (error) {
              expect(error).toBeInstanceOf(PivotError);
              if (!(error as PivotError).mayHaveSucceeded) expect(refundsFor().length).toBe(before);
            }
            expect(refundsFor().length).toBeLessThanOrEqual(1);
          }
          expect(done).toBe(true);
          expect(refundsFor()).toHaveLength(1);
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe("chaos: cancelPayment", () => {
  it("reports cancelled only when Pivot cancelled it, and never hides a payment", async () => {
    await fc.assert(
      fc.asyncProperty(
        rules([["POST", /\/cancel$/], ["GET", /^\/v2\/payments\/[^/]+$/], TOKEN]),
        fc.integer({ min: 0, max: 3 }),
        fc.boolean(),
        async (faults, maxRetries, customerPaysFirst) => {
          const { client, fake } = chaosClient(maxRetries);
          const { session } = await client.createPayment(paymentInput());
          if (customerPaysFirst) fake.pay(session.id);
          for (const rule of faults) fake.inject(rule);

          let cancelled: PaymentSession | undefined;
          for (let attempt = 0; attempt < 40 && !cancelled; attempt++) {
            const before = fake.sessions.get(session.id)?.status;
            try {
              cancelled = await client.cancelPayment(session.id, "REQUESTED_BY_CUSTOMER");
              expect(cancelled.status).toBe("CANCELLED");
              expect(fake.sessions.get(session.id)?.status).toBe("CANCELLED");
            } catch (error) {
              expect(error).toBeInstanceOf(PivotError);
              if (!(error as PivotError).mayHaveSucceeded) expect(fake.sessions.get(session.id)?.status).toBe(before);
            }
            if (customerPaysFirst) expect(fake.sessions.get(session.id)?.status).toBe("PAID");
          }
          expect(cancelled !== undefined).toBe(!customerPaysFirst);
        },
      ),
      { numRuns: RUNS },
    );
  });
});

/**
 * The sync rules under concurrency. Pivot's true state moves forward (pending,
 * then a final state, possibly a late payment after expiry). Several workers
 * (webhooks, reconciliation jobs) each read the stored row, fetch a snapshot of
 * Pivot's state, and later apply their plan with a compare-and-set, in any
 * interleaving. Whatever the interleaving:
 *  - the order is fulfilled at most once;
 *  - a paid row never changes again;
 *  - after a final quiet sync, the row reflects every payment Pivot received.
 */
describe("chaos: concurrent sync with compare-and-set", () => {
  type Truth = "REQUIRE_PAYMENT_METHOD" | "PAID" | "EXPIRED" | "CANCELLED" | "FAILED";
  const session = (truth: Truth, paidValue: number): PaymentSession => {
    const charges =
      truth === "PAID" ? [chargeData({ capturedAmount: { value: paidValue, currency: "IDR" } })] : truth === "FAILED" ? [chargeData({ status: "FAILED", capturedAmount: null })] : null;
    return parsePaymentSession(sessionData({ status: truth === "FAILED" ? "CANCELLED" : truth, cancellationReason: truth === "FAILED" ? "CHARGE_FAILED" : undefined, chargeDetails: charges }));
  };

  const truthPath = fc
    .tuple(fc.constantFrom<Truth>("PAID", "EXPIRED", "CANCELLED", "FAILED"), fc.boolean())
    .map(([final, lateAfterExpiry]): Truth[] => (final === "EXPIRED" && lateAfterExpiry ? ["REQUIRE_PAYMENT_METHOD", "EXPIRED", "PAID"] : ["REQUIRE_PAYMENT_METHOD", final]));

  // One event: advance Pivot's truth, or a worker step (read row, fetch, apply).
  const event = fc.oneof(
    fc.constant({ kind: "advance" as const, worker: 0 }),
    fc.record({ kind: fc.constantFrom("read" as const, "fetch" as const, "apply" as const), worker: fc.integer({ min: 0, max: 3 }) }),
  );

  it("fulfils at most once, never un-pays, and ends consistent", () => {
    fc.assert(
      fc.property(truthPath, fc.array(event, { maxLength: 40 }), fc.constantFrom(49000, 48000, 50000), (path, events, paidValue) => {
        const expected = { clientReferenceId: "order-1", amount: { value: 49000, currency: "IDR" } };
        let truthIndex = 0;
        const row: { status: PaymentOutcome; fulfilled: number } = { status: "pending", fulfilled: 0 };
        const workers = new Map<number, { read?: PaymentOutcome; fetched?: PaymentSession }>();
        let everPaid = false;

        const apply = (w: { read?: PaymentOutcome; fetched?: PaymentSession }) => {
          if (w.read === undefined || w.fetched === undefined) return;
          const plan = planPaymentSync(w.read, w.fetched, expected);
          if (plan.decision.next !== w.read && row.status === w.read) {
            const wasPaid = row.status === "paid";
            row.status = plan.decision.next;
            if (plan.shouldFulfil) row.fulfilled += 1;
            expect(wasPaid).toBe(false);
          }
        };

        for (const e of events) {
          if (e.kind === "advance") {
            truthIndex = Math.min(truthIndex + 1, path.length - 1);
            if (path[truthIndex] === "PAID") everPaid = true;
            continue;
          }
          const w = workers.get(e.worker) ?? {};
          workers.set(e.worker, w);
          if (e.kind === "read") w.read = row.status;
          if (e.kind === "fetch") w.fetched = session(path[truthIndex] as Truth, paidValue);
          if (e.kind === "apply") {
            apply(w);
            workers.delete(e.worker);
          }
          expect(row.fulfilled).toBeLessThanOrEqual(1);
        }

        // Quiet period: Pivot reaches its final state; reconciliation runs until nothing changes.
        truthIndex = path.length - 1;
        if (path[truthIndex] === "PAID") everPaid = true;
        for (let i = 0; i < 3; i++) apply({ read: row.status, fetched: session(path[truthIndex] as Truth, paidValue) });

        expect(row.fulfilled).toBeLessThanOrEqual(1);
        if (everPaid && paidValue === 49000) {
          expect(row.status).toBe("paid");
          expect(row.fulfilled).toBe(1);
        } else if (everPaid) {
          // Under- or overpaid: never fulfilled or marked paid automatically (needsAttention instead).
          expect(row.fulfilled).toBe(0);
          expect(row.status).not.toBe("paid");
        } else {
          expect(row.fulfilled).toBe(0);
          expect(row.status).not.toBe("paid");
          expect(row.status).not.toBe("pending");
        }
      }),
      { numRuns: 2000 },
    );
  });
});

describe("chaos: reconcilePayments", () => {
  it("accounts for every record, fulfils at most once, and converges once faults stop", async () => {
    await fc.assert(
      fc.asyncProperty(
        rules([["GET", /^\/v2\/payments/], TOKEN]),
        fc.array(fc.constantFrom("pay", "expire", "fail", "wait", "missing", "underpay"), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 2 }),
        async (faults, fates, concurrency, maxRetries) => {
          const { client, fake } = chaosClient(maxRetries);
          const rows = new Map<string, { status: PaymentOutcome; fulfilled: number; sessionId?: string }>();
          for (const fate of fates) {
            if (fate === "missing") {
              rows.set(uniqueRef(), { status: "pending", fulfilled: 0 });
              continue;
            }
            const input = paymentInput();
            const { session } = await client.createPayment(input);
            rows.set(input.clientReferenceId, { status: "pending", fulfilled: 0, sessionId: session.id });
            if (fate === "pay") fake.pay(session.id);
            if (fate === "underpay") fake.pay(session.id, 1000);
            if (fate === "expire") fake.expire(session.id);
            if (fate === "fail") fake.fail(session.id);
          }
          for (const rule of faults) fake.inject(rule);

          const run = async () => {
            // Every row twice: duplicates race each other through the compare-and-set.
            const records = [...rows.entries()].flatMap(([ref, row]) => {
              const record = { clientReferenceId: ref, paymentSessionId: row.sessionId, current: row.status, amount: 49000 };
              return [record, { ...record }];
            });
            const report = await client.reconcilePayments({
              payments: records,
              concurrency,
              apply: async (record, { plan }) => {
                await new Promise((r) => setTimeout(r, 0));
                const row = rows.get(record.clientReferenceId)!;
                if (row.status !== record.current) return false;
                expect(row.status).not.toBe("paid");
                row.status = plan.decision.next;
                if (plan.shouldFulfil) row.fulfilled += 1;
                return true;
              },
            });
            expect(report.checked).toBe(records.length);
            const syncFailures = report.failed.filter((f) => f.stage === "sync").length;
            expect(report.changed + report.raced + report.unchanged + report.notFound + syncFailures).toBe(records.length);
            expect(report.failed.every((f) => f.stage === "sync")).toBe(true);
            for (const row of rows.values()) expect(row.fulfilled).toBeLessThanOrEqual(1);
            return report;
          };

          await run();
          // Drain any faults left over, then a clean run must settle everything.
          for (let i = 0; i < 20; i++) {
            const report = await run();
            if (report.failed.length === 0) break;
          }
          const final = await run();
          expect(final.failed).toEqual([]);
          expect(final.changed).toBe(0);
          [...rows.values()].forEach((row, i) => {
            const fate = fates[i];
            const expected: Record<string, PaymentOutcome> = { pay: "paid", expire: "expired", fail: "failed", wait: "pending", missing: "pending", underpay: "pending" };
            expect(row.status).toBe(expected[fate as string]);
            expect(row.fulfilled).toBe(fate === "pay" ? 1 : 0);
          });
        },
      ),
      { numRuns: RUNS },
    );
  });
});
