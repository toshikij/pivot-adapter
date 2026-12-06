/**
 * Regression tests from an independent review. Each reproduces a bug that was
 * found and fixed; they must keep passing.
 */
import { describe, expect, it } from "vitest";
import { PivotClient, type PaymentRecord } from "../src/client.js";
import { PivotApiError, PivotConflictError } from "../src/errors.js";
import { parsePaymentSession } from "../src/schemas.js";
import { planPaymentSync } from "../src/status.js";
import { FakePivot } from "../src/testing/fake-pivot.js";
import { chargeData, fakeClient, paymentInput, sessionData, uniqueRef } from "./helpers.js";

type Transform = (body: Record<string, unknown>, path: string, method: string) => Record<string, unknown>;

function tamperedClient(fake: FakePivot, transform: Transform) {
  return new PivotClient({
    ...fake.clientOptions(),
    sleep: async () => undefined,
    fetch: async (url, init) => {
      const res = await fake.fetch(url, init);
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify(transform(body, new URL(url).pathname, init.method ?? "GET")), { status: res.status });
    },
  });
}

const expected = { clientReferenceId: "order-1", amount: { value: 49000, currency: "IDR" } };

async function settlesWithin<T>(p: Promise<T>, ms: number): Promise<boolean> {
  return Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
}

// ----------------------------------------------------------------- status.ts

describe("REVIEW status: money collected on a non-paid session", () => {
  it("EXPIRED session with a SUCCESS charge must be flagged (money collected, order closed silently)", () => {
    const session = parsePaymentSession(sessionData({ status: "EXPIRED", chargeDetails: [chargeData()] }));
    const plan = planPaymentSync("pending", session, expected);
    // Today: decision apply -> expired, needsAttention false, mismatch null: 49000 collected, nobody told.
    expect(plan.needsAttention).toBe(true);
  });

  it("CANCELLED (VOID_SESSION) session with a SUCCESS charge must be flagged", () => {
    const session = parsePaymentSession(sessionData({ status: "CANCELLED", cancellationReason: "VOID_SESSION", chargeDetails: [chargeData()] }));
    const plan = planPaymentSync("pending", session, expected);
    expect(plan.needsAttention).toBe(true);
  });
});

describe("REVIEW status: PAID with no evidence of collected money", () => {
  it("PAID session whose only charge FAILED must not fulfil", () => {
    const session = parsePaymentSession(sessionData({ status: "PAID", chargeDetails: [chargeData({ status: "FAILED", capturedAmount: null })] }));
    const plan = planPaymentSync("pending", session, expected);
    // Today: paidAmount falls back to session.amount -> shouldFulfil true.
    expect(plan.shouldFulfil).toBe(false);
    expect(plan.needsAttention).toBe(true);
  });

  it("PAID session whose only charge is WAITING_FOR_CAPTURE must not fulfil", () => {
    const session = parsePaymentSession(sessionData({ status: "PAID", chargeDetails: [chargeData({ status: "WAITING_FOR_CAPTURE", capturedAmount: null })] }));
    const plan = planPaymentSync("pending", session, expected);
    expect(plan.shouldFulfil).toBe(false);
  });

  it("syncPayment by reference (list endpoint without chargeDetails) cannot see an underpayment, yet says shouldFulfil", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const input = paymentInput();
    const { session } = await client.createPayment(input);
    fake.pay(session.id, 10000); // customer paid 10000 of 49000
    // The list endpoint omits charge details (as the code comment in paymentState says some list endpoints do).
    const listNoCharges = tamperedClient(fake, (b, path, method) =>
      method === "GET" && path === "/v2/payments" ? { ...b, data: (b.data as Record<string, unknown>[]).map((s) => ({ ...s, chargeDetails: null })) } : b,
    );
    const { plan } = await listNoCharges.syncPayment({ clientReferenceId: input.clientReferenceId, current: "pending", amount: 49000 });
    expect(plan?.shouldFulfil).toBe(false);
  });

  it("successful charges in two currencies give a mismatch plan, not a thrown PivotValidationError", () => {
    const session = parsePaymentSession(
      sessionData({
        status: "PAID",
        chargeDetails: [chargeData(), chargeData({ id: "c2", amount: { value: 3, currency: "USD" }, capturedAmount: { value: 3, currency: "USD" } })],
      }),
    );
    expect(() => planPaymentSync("pending", session, expected)).not.toThrow();
  });
});

// ---------------------------------------------------------------- reconcile.ts

describe("REVIEW reconcile: never throws after validation", () => {
  it("an iterable whose [Symbol.iterator]() throws ends in a report, not a rejection", async () => {
    const { client } = fakeClient();
    const source = {
      [Symbol.iterator]() {
        throw new Error("cursor could not be opened");
      },
    } as unknown as Iterable<PaymentRecord>;
    const result = await client.reconcilePayments({ payments: source, apply: () => true }).then(
      (report) => ({ ok: true as const, report }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    expect(result.ok).toBe(true);
  });

  it("a record whose clientReferenceId getter throws (e.g. detached ORM entity) is listed in failed, not a rejection", async () => {
    const { client } = fakeClient();
    const bad = {
      current: "pending",
      amount: 1,
      get clientReferenceId(): string {
        throw new Error("entity detached");
      },
    } as unknown as PaymentRecord;
    const good = { clientReferenceId: uniqueRef(), current: "pending" as const, amount: 1 };
    const result = await client.reconcilePayments({ payments: [bad, good], apply: () => true, concurrency: 1 }).then(
      (report) => ({ ok: true as const, report }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("REVIEW reconcile: a hook that never resolves", () => {
  it("abort + time budget still end the run", async () => {
    const { client } = fakeClient();
    const controller = new AbortController();
    const running = client.reconcilePayments({
      payments: [{ clientReferenceId: uniqueRef(), current: "pending", amount: 1 }],
      apply: () => true,
      onNotFound: () => new Promise<void>(() => undefined), // e.g. waiting on a row lock forever
      timeBudgetMs: 50,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    // Stop at 20 ms, then STOP_GRACE_MS (1 s) for records still running.
    expect(await settlesWithin(running, 1500)).toBe(true);
    const report = await running;
    expect(report.stopped).toBe("aborted");
    expect(report.failed).toEqual([expect.objectContaining({ stage: "abandoned" })]);
  });
});

// ------------------------------------------------------------------ client.ts

describe("REVIEW cancelPayment under a lost response", () => {
  it("customer paid, cancel response lost: the caller must be told the cancel certainly did NOT happen", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "network-after" } });
    const error = (await client.cancelPayment(session.id, "VOID_SESSION").catch((e: unknown) => e)) as PivotApiError;
    expect(error).toBeInstanceOf(Error);
    // The lookup proved the session is PAID, so the cancel did not take effect.
    expect(error.mayHaveSucceeded).toBe(false);
  });

  it("same with retries disabled: a PivotNetworkError(mayHaveSucceeded) is thrown although the lookup saw PAID", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "network-after" } });
    const error = (await client.cancelPayment(session.id, "VOID_SESSION").catch((e: unknown) => e)) as PivotApiError;
    expect(error.mayHaveSucceeded).toBe(false);
  });
});

describe("REVIEW confirmPayment", () => {
  it("confirming a session that was cancelled must not be reported as a successful confirm", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    await client.cancelPayment(session.id, "VOID_SESSION");
    // Pivot answers 422 (cannot confirm); the recovery sees status CANCELLED + type QR and calls it done.
    await expect(client.confirmPayment(session.id, { paymentMethod: { type: "QR" }, paymentMethodOptions: {} })).rejects.toBeInstanceOf(Error);
  });
});

describe("REVIEW capturePayment", () => {
  it("two partial captures of the same amount are two captures, not one replayed", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const first = await client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 10000, idempotencyKey: "firstcapture00000000" });
    const second = await client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 10000, idempotencyKey: "secondcapture0000000" });
    expect(fake.requests.filter((r) => r.path.endsWith("/capture"))).toHaveLength(2);
    // Same derived X-REQUEST-ID -> Pivot replays the first capture: only 10000 captured, caller believes 20000.
    expect(second.id).not.toBe(first.id);
  });

  it("a final partial capture with releaseRemainingAmount after one of the same amount is not refused as an idempotency conflict", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    await client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 10000, idempotencyKey: "firstcapture00000000" });
    await expect(client.capturePayment(session.id, { releaseRemainingAmount: true, amount: 10000, idempotencyKey: "finalcapture00000000" })).resolves.toBeDefined();
    // Without a key a partial capture is refused before anything is sent.
    await expect(client.capturePayment(session.id, { releaseRemainingAmount: true, amount: 10000 })).rejects.toThrow(/idempotencyKey/);
  });
});

describe("REVIEW createRefund amount checks", () => {
  it("a full refund request answered with a partial refund (isFullAmount missing) is a conflict", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const partialNoFlag = tamperedClient(fake, (b, path, method) =>
      method === "POST" && path === "/v1/refunds" ? { ...b, data: { ...(b.data as object), isFullAmount: null, amount: { value: "1000.00", currency: "IDR" } } } : b,
    );
    await expect(partialNoFlag.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" })).rejects.toBeInstanceOf(
      PivotConflictError,
    );
  });

  it("a PivotConflictError thrown for a refund Pivot just CREATED must not claim mayHaveSucceeded=false", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const otherAmount = tamperedClient(fake, (b, path, method) =>
      method === "POST" && path === "/v1/refunds" ? { ...b, data: { ...(b.data as object), amount: { value: "2000.00", currency: "IDR" } } } : b,
    );
    const error = (await otherAmount
      .createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, amount: 1000, reason: "OTHERS" })
      .catch((e: unknown) => e)) as PivotConflictError;
    expect(error).toBeInstanceOf(PivotConflictError);
    expect(fake.refunds.size).toBe(1); // the refund exists
    // README: false means "Pivot certainly did not perform the operation. You may change the input and try again."
    expect(error.mayHaveSucceeded).toBe(true);
  });

  it("a refund refused while unpaid can be created with the same reference once the payment is paid", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const input = { clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" as const };
    await expect(client.createRefund(input)).rejects.toMatchObject({ status: 422, mayHaveSucceeded: false });
    fake.pay(session.id);
    // An API that stores the 4xx under the derived X-REQUEST-ID replays it (the fake does, for 24 h).
    await expect(client.createRefund(input)).rejects.toMatchObject({ status: 422 });
    // Documented remedy: same reference, fresh idempotencyKey. The reference still prevents a duplicate.
    await expect(client.createRefund({ ...input, idempotencyKey: "afterpaid00000000000" })).resolves.toMatchObject({ recovered: false });
    await expect(client.createRefund({ ...input, idempotencyKey: "afterpaid00000000001" })).resolves.toMatchObject({ recovered: true });
    expect(fake.refunds.size).toBe(1);
  });
});

describe("REVIEW createPayment lookup", () => {
  it("two sessions for one reference found during recovery is a conflict, not an 'ambiguous, retry later'", async () => {
    const fake = new FakePivot();
    const input = paymentInput();
    const { client } = fakeClient({ fake });
    const { session } = await client.createPayment(input);
    const dup = new PivotClient({
      ...fake.clientOptions(),
      retry: { maxRetries: 0 },
      sleep: async () => undefined,
      fetch: async (url, init) => {
        const res = await fake.fetch(url, init);
        const body = (await res.json()) as Record<string, unknown>;
        const path = new URL(url).pathname;
        const out =
          init.method === "GET" && path === "/v2/payments"
            ? { ...body, data: [...(body.data as object[]), { ...(body.data as Record<string, unknown>[])[0], id: "other" }] }
            : body;
        return new Response(JSON.stringify(out), { status: res.status });
      },
    });
    expect(session.id).toBeDefined();
    // The create's response is lost, so the client looks the reference up and finds two sessions.
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    const error = await dup.createPayment(input).catch((e: unknown) => e);
    // Today: PivotAmbiguousOutcomeError ("retry later with the same reference") -> retried forever.
    expect(error).toBeInstanceOf(PivotConflictError);
  });
});
