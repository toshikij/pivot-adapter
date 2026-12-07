/**
 * The defensive paths added after the independent review: raw card data
 * scanning, shipping fees, partial lists, sessions without charges, confirm and
 * refund recovery edge cases, aborts around token fetching, and the
 * reconcile loop's late finishes.
 */
import { describe, expect, it, vi } from "vitest";
import { PivotClient } from "../src/client.js";
import { PivotAbortError, PivotAuthError, PivotConflictError, PivotError, PivotResponseError, PivotStateError, PivotValidationError } from "../src/errors.js";
import { runReconciliation, STOP_GRACE_MS, type PlanLike } from "../src/reconcile.js";
import { buildConfirmRequest, buildCreatePaymentRequest, looksLikeCardNumber } from "../src/requests.js";
import { randomIdempotencyKey } from "../src/idempotency.js";
import { FakePivot } from "../src/testing/fake-pivot.js";
import { fakeClient, ok, paymentInput, scriptedTransport, uniqueRef } from "./helpers.js";

const NOW = Date.parse("2026-12-06T00:00:00Z");

type Transform = (body: Record<string, unknown>, path: string, method: string) => Record<string, unknown>;

function tamperedClient(fake: FakePivot, transform: Transform) {
  return new PivotClient({
    ...fake.clientOptions(),
    sleep: async () => undefined,
    retry: { maxRetries: 0 },
    fetch: async (url, init) => {
      const res = await fake.fetch(url, init);
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify(transform(body, new URL(url).pathname, init.method ?? "GET")), { status: res.status });
    },
  });
}

function issuePaths(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PivotValidationError);
    return (error as PivotValidationError).issues.map((i) => i.field);
  }
  throw new Error("expected a validation error");
}

// ------------------------------------------------------------- card numbers

describe("looksLikeCardNumber", () => {
  it.each([
    ["4111111111111111", true],
    ["4111 1111 1111 1111", true],
    ["4111-1111-1111-1111", true],
    ["5555555555554444", true],
    ["378282246310005", true], // 15 digits (Amex)
    ["4222222222222", true], // 13 digits
    ["6011000990139424", true],
    [4111111111111111, true],
    ["4111111111111112", false], // fails Luhn
    ["411111111111", false], // 12 digits
    ["41111111111111111111", false], // 20 digits
    ["4111x111111111111", false],
    ["", false],
    [null, false],
    [undefined, false],
    [{}, false],
    [4111111111111112, false],
  ])("%s -> %s", (value, expected) => {
    expect(looksLikeCardNumber(value)).toBe(expected);
  });

  it("doubles every second digit from the right (a digit doubled above 9 has 9 taken off)", () => {
    // 59 -> 9 + (5*2-9=1) = 10: valid Luhn shape, but too short; pad with zeros on the left.
    expect(looksLikeCardNumber("0000000000059")).toBe(true);
    expect(looksLikeCardNumber("0000000000058")).toBe(false);
  });
});

describe("raw card data is refused wherever it hides", () => {
  const base = paymentInput({ mode: "API", paymentMethod: { type: "CARD" } });
  const withCard = (card: Record<string, unknown>, options: Record<string, unknown> = {}) =>
    buildConfirmRequest({ paymentMethod: { type: "CARD", card }, paymentMethodOptions: options });

  it("flags card-number keys under any spelling", () => {
    for (const key of ["number", "Card_Number", "card-number", "PAN", "cvv", "CVC2", "exp_month", "expiryYear", "track2", "networkTokenCryptogram"]) {
      expect(issuePaths(() => withCard({ [key]: "x" }))).toEqual([`paymentMethod.card.${key}`]);
    }
  });

  it("flags a Luhn-valid value under an innocent key, nested in objects and arrays", () => {
    expect(issuePaths(() => withCard({ encryptedCard: "e", extra: { list: ["ok", "4111111111111111"] } }))).toEqual(["paymentMethod.card.extra.list.1"]);
  });

  it("scans card options fully and other options by top-level key only", () => {
    expect(issuePaths(() => withCard({ encryptedCard: "e" }, { card: { nested: { cvv: "123" } }, cvc: "1", qr: { number: "kept" } }))).toEqual([
      "paymentMethodOptions.card.nested.cvv",
      "paymentMethodOptions.cvc",
    ]);
  });

  it("refuses structures nested deeper than it scans", () => {
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 40; i++) deep = { d: deep };
    const paths = issuePaths(() => withCard({ encryptedCard: "e", deep }));
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/^paymentMethod\.card\.deep(\.d)+$/);
  });

  it("accepts encrypted cards and tokens", () => {
    expect(withCard({ encryptedCard: "e" }).body.paymentMethod).toEqual({ type: "CARD", card: { encryptedCard: "e" } });
    expect(withCard({ token: "tok_123" }, { card: { captureMethod: "manual" } }).body.paymentMethodOptions).toEqual({ card: { captureMethod: "manual" } });
  });

  it("applies to payment creation too", () => {
    expect(issuePaths(() => buildCreatePaymentRequest({ ...base, paymentMethod: { type: "CARD", card: { pan: "4111111111111111" } } }, NOW))).toEqual(["paymentMethod.card.pan"]);
  });
});

// ------------------------------------------------------------ shipping fee

describe("shippingInfo.shippingFee", () => {
  const withFee = (shippingFee: unknown) =>
    paymentInput({ orderInformation: { productDetails: [{ type: "DIGITAL", name: "Paket", quantity: 1, price: 49000 }], shippingInfo: { method: "REGULAR", shippingFee } as never } });

  it("is sent as a number in the payment currency", () => {
    const built = buildCreatePaymentRequest(withFee({ value: "15000", currency: "IDR" }), NOW);
    expect((built.body.orderInformation as { shippingInfo: unknown }).shippingInfo).toEqual({ method: "REGULAR", shippingFee: { value: 15000, currency: "IDR" } });
  });

  it("must be in the payment currency", () => {
    expect(issuePaths(() => buildCreatePaymentRequest(withFee({ value: 1, currency: "USD" }), NOW))).toEqual(["orderInformation.shippingInfo.shippingFee.currency"]);
  });

  it.each([-1, 0.5, "abc", Number.NaN])("refuses a value of %s", (value) => {
    expect(issuePaths(() => buildCreatePaymentRequest(withFee({ value, currency: "IDR" }), NOW))).toEqual(["orderInformation.shippingInfo.shippingFee.value"]);
  });

  it("leaves shippingInfo without a fee untouched", () => {
    const built = buildCreatePaymentRequest(paymentInput({ orderInformation: { productDetails: [{ type: "DIGITAL", name: "P", quantity: 1, price: 49000 }], shippingInfo: { method: "REGULAR" } } }), NOW);
    expect((built.body.orderInformation as { shippingInfo: unknown }).shippingInfo).toEqual({ method: "REGULAR" });
  });
});

// ------------------------------------------------------------ partial lists

describe("lookups refuse to answer from a partial list", () => {
  const partial = { page: 1, perPage: 10, totalItems: 25, totalPages: 3 };

  it("a session lookup with no match but more items on other pages", async () => {
    const fake = new FakePivot();
    const client = tamperedClient(fake, (body, path, method) => (method === "GET" && path === "/v2/payments" ? { ...body, data: [], pagination: partial } : body));
    await expect(client.findPaymentByClientReferenceId(uniqueRef())).rejects.toThrow(PivotResponseError);
    await expect(client.findPaymentByClientReferenceId(uniqueRef())).rejects.toThrow(/0 of 25 payment sessions/);
  });

  it("a refund lookup the same way", async () => {
    const fake = new FakePivot();
    const client = tamperedClient(fake, (body, path, method) => (method === "GET" && path === "/v1/refunds" ? { ...body, data: [], pagination: partial } : body));
    await expect(client.findRefundByClientReferenceId(uniqueRef())).rejects.toThrow(/0 of 25 refunds/);
  });

  it("a charge lookup when Pivot holds more charges than it returned", async () => {
    const fake = new FakePivot();
    const client = tamperedClient(fake, (body, path) => (path === "/v2/charges" ? { ...body, pagination: partial } : body));
    await expect(client.findChargesByClientReferenceId(uniqueRef())).rejects.toThrow(/0 of 25 charges/);
  });
});

// ---------------------------------------------------- sessions without charges

describe("a final session returned without its charges", () => {
  it("gets its charges fetched before its state is decided", async () => {
    const fake = new FakePivot();
    const stripCharges: Transform = (body, path, method) =>
      method === "GET" && /^\/v2\/payments\/[^/]+$/.test(path) ? { ...body, data: { ...(body.data as object), chargeDetails: null } } : body;
    const client = tamperedClient(fake, stripCharges);
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const state = await client.getPaymentState(session.id);
    expect(state.outcome).toBe("paid");
    expect(state.paidAmount).toEqual({ value: 49000, currency: "IDR" });
    expect(state.session.chargeDetails).toHaveLength(1);
    expect(state.session.chargeDetails[0]?.paymentSessionId).toBe(session.id);
  });

  it("keeps only the charges of that session", async () => {
    const fake = new FakePivot();
    const client = tamperedClient(fake, (body, path, method) => {
      if (method === "GET" && /^\/v2\/payments\/[^/]+$/.test(path)) return { ...body, data: { ...(body.data as object), chargeDetails: [] } };
      if (path === "/v2/charges") {
        const data = body.data as Record<string, unknown>[];
        return { ...body, data: [...data, { ...data[0], id: "other", paymentSessionId: "another-session" }], pagination: { page: 1, perPage: 100, totalItems: 2, totalPages: 1 } };
      }
      return body;
    });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const state = await client.getPaymentState(session.id);
    expect(state.session.chargeDetails.map((c) => c.paymentSessionId)).toEqual([session.id]);
  });

  it("an unpaid session without charges is not looked up further", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const before = fake.requests.length;
    await client.getPaymentState(session.id);
    expect(fake.requests.slice(before).map((r) => r.path)).toEqual([`/v2/payments/${session.id}`]);
  });
});

// ------------------------------------------------------------ confirm recovery

describe("confirm recovery decides by method type", () => {
  const qr = { paymentMethod: { type: "QR" as const }, paymentMethodOptions: {} };

  async function paidWithQr() {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    await client.confirmPayment(session.id, qr);
    fake.pay(session.id);
    return { client, fake, session };
  }

  it("a confirm with another method on a session paid by QR can never happen", async () => {
    const { client, session } = await paidWithQr();
    const error = await client.confirmPayment(session.id, { paymentMethod: { type: "EWALLET" }, paymentMethodOptions: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotStateError);
    expect(error).toMatchObject({ mayHaveSucceeded: false, session: { status: "PAID" } });
  });

  it("a confirm with the same method on a session paid by it is recovered", async () => {
    const { client, session } = await paidWithQr();
    // Other options, so a different derived key: Pivot refuses it, and the lookup shows it done.
    await expect(client.confirmPayment(session.id, { ...qr, paymentMethodOptions: { qr: {} } })).resolves.toMatchObject({ status: "PAID" });
  });

  it("a confirm on an expired session can never happen", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    fake.expire(session.id);
    await expect(client.confirmPayment(session.id, qr)).rejects.toBeInstanceOf(PivotStateError);
  });

  it("a cancel on a paid session can never happen", async () => {
    const { client, session } = await paidWithQr();
    await expect(client.cancelPayment(session.id, "VOID_SESSION")).rejects.toBeInstanceOf(PivotStateError);
  });
});

// ------------------------------------------------------------ refund recovery

describe("refund recovery", () => {
  it("a conflict found by the lookup is rethrown as a conflict, not as ambiguous", async () => {
    const fake = new FakePivot();
    const client = tamperedClient(fake, (body, path, method) => {
      if (method !== "GET" || path !== "/v1/refunds") return body;
      const data = body.data as unknown[];
      return { ...body, data: [...data, ...data], pagination: { page: 1, perPage: 10, totalItems: data.length * 2, totalPages: 1 } };
    });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-after" } });
    const error = await client.createRefund({ clientReferenceId: uniqueRef("refund"), paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotConflictError);
    expect(error).toMatchObject({ mayHaveSucceeded: true });
  });
});

// ------------------------------------------------------- aborts around tokens

describe("transport: aborts around the token", () => {
  const send = (transport: ReturnType<typeof scriptedTransport>["transport"], signal?: AbortSignal) =>
    transport.send({ operation: "payments.get", method: "GET", path: "/v2/payments/x", auth: "token", signal });

  it("an abort while the token is being fetched ends the call without sending", async () => {
    const { transport, tokens, calls } = scriptedTransport([]);
    const controller = new AbortController();
    tokens.getToken.mockImplementationOnce(() => {
      controller.abort(new Error("stop"));
      return new Promise<string>(() => undefined);
    });
    await expect(send(transport, controller.signal)).rejects.toBeInstanceOf(PivotAbortError);
    expect(calls).toHaveLength(0);
  });

  it("an abort while waiting on a slow token ends the call", async () => {
    const { transport, tokens, calls } = scriptedTransport([]);
    const controller = new AbortController();
    tokens.getToken.mockImplementationOnce(() => new Promise<string>(() => undefined));
    const pending = send(transport, controller.signal);
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toBeInstanceOf(PivotAbortError);
    expect(calls).toHaveLength(0);
  });

  it("a token failure with a signal present is an auth error", async () => {
    const { transport, tokens } = scriptedTransport([]);
    tokens.getToken.mockImplementationOnce(() => Promise.reject(new Error("token endpoint down")));
    const error = await send(transport, new AbortController().signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotAuthError);
    expect(error).toMatchObject({ mayHaveSucceeded: false });
  });

  it("an abort that lands just as the token arrives still stops the send", async () => {
    const { transport, tokens, calls } = scriptedTransport([]);
    const controller = new AbortController();
    tokens.getToken.mockImplementationOnce(() => {
      let resolve!: (t: string) => void;
      const token = new Promise<string>((r) => (resolve = r));
      // Registered after the transport's own handler, so it runs once the token is in hand.
      queueMicrotask(() => {
        void token.then(() => {
          controller.abort();
        });
        resolve("token-late");
      });
      return token;
    });
    await expect(send(transport, controller.signal)).rejects.toBeInstanceOf(PivotAbortError);
    expect(calls).toHaveLength(0);
  });

  it("a token with a signal that is never aborted is used", async () => {
    const { transport, calls } = scriptedTransport([() => ok({ id: "x" })]);
    await expect(send(transport, new AbortController().signal)).resolves.toMatchObject({ status: 200 });
    expect(calls[0]?.headers.authorization).toBe("Bearer token-1");
  });

  it("a body that cannot be serialised is refused before anything is sent", async () => {
    const { transport, calls } = scriptedTransport([]);
    const error = await transport
      .send({ operation: "payments.create", method: "POST", path: "/v2/payments", body: { amount: 1n }, auth: "token" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotError);
    expect(error).toMatchObject({ message: "payments.create: the request could not be built", mayHaveSucceeded: false });
    expect(calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------ reconcile loop

interface Rec {
  clientReferenceId: string;
  current: string;
}
const plan = (next: string, needsAttention = false): { plan: PlanLike } => ({ plan: { decision: { next }, needsAttention } });
const settings = (over: Partial<{ concurrency: number; timeBudgetMs: number; signal: AbortSignal }> = {}) => ({
  concurrency: 1,
  timeBudgetMs: undefined,
  signal: undefined,
  ...over,
});

describe("runReconciliation late finishes", () => {
  it("the time budget timer stops a run whose sync never settles", async () => {
    const started = Date.now();
    const report = await runReconciliation<Rec, { plan: PlanLike }>(
      [{ clientReferenceId: "a", current: "pending" }],
      () => new Promise(() => undefined),
      { apply: async () => true },
      settings({ timeBudgetMs: 10 }),
      Date.now,
    );
    expect(report.stopped).toBe("time_budget");
    expect(report.failed).toEqual([expect.objectContaining({ clientReferenceId: "a", stage: "abandoned" })]);
    expect(Date.now() - started).toBeLessThan(10 + 2 * STOP_GRACE_MS + 500);
  });

  it("a record that throws outside every hook is reported, not thrown", async () => {
    const hostile = {
      clientReferenceId: "h",
      get current(): string {
        throw new Error("detached entity");
      },
    };
    const report = await runReconciliation<Rec, { plan: PlanLike }>([hostile], async () => plan("paid"), { apply: async () => true }, settings(), Date.now);
    expect(report.stopped).toBe("completed");
    expect(report.failed).toEqual([expect.objectContaining({ clientReferenceId: "h", stage: "sync" })]);
  });

  it("a record the source yields after the report is returned is ignored", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const records: AsyncIterable<Rec> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await gate;
          return { done: false, value: { clientReferenceId: "late", current: "pending" } };
        },
      }),
    };
    const sync = vi.fn(async () => plan("paid"));
    const controller = new AbortController();
    const running = runReconciliation<Rec, { plan: PlanLike }>(records, sync, { apply: async () => true }, settings({ signal: controller.signal }), Date.now);
    // Abort once the pull is waiting on the source.
    setTimeout(() => controller.abort(), 5);
    const report = await running;
    expect(report).toMatchObject({ stopped: "aborted", checked: 0, failed: [] });
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(report.checked).toBe(0);
    expect(sync).not.toHaveBeenCalled();
  });
  it("an abandoned record that finishes late changes nothing in the report", async () => {
    let finishSync!: (value: { plan: PlanLike }) => void;
    let failSync!: (error: Error) => void;
    const syncs = [
      new Promise<{ plan: PlanLike }>((r) => (finishSync = r)),
      new Promise<{ plan: PlanLike }>((_, reject) => (failSync = reject)),
    ];
    const apply = vi.fn(async () => true);
    const controller = new AbortController();
    const running = runReconciliation<Rec, { plan: PlanLike }>(
      [{ clientReferenceId: "a", current: "pending" }, { clientReferenceId: "b", current: "pending" }],
      async () => syncs.shift() ?? plan("paid"),
      { apply },
      settings({ concurrency: 2, signal: controller.signal }),
      Date.now,
    );
    setTimeout(() => controller.abort(), 5);
    const report = await running;
    const snapshot = structuredClone({ ...report, failed: report.failed.map((f) => ({ ref: f.clientReferenceId, stage: f.stage })) });
    expect(snapshot.failed).toEqual([{ ref: "a", stage: "abandoned" }, { ref: "b", stage: "abandoned" }]);
    finishSync(plan("paid", true));
    failSync(new Error("late failure"));
    await new Promise((r) => setTimeout(r, 10));
    // The late finish was applied (the app's compare-and-set keeps it safe) but not counted.
    expect(apply).toHaveBeenCalledTimes(1);
    expect({ ...report, failed: report.failed.map((f) => ({ ref: f.clientReferenceId, stage: f.stage })) }).toEqual(snapshot);
  });

  it("a source that fails after the report is returned does not change it", async () => {
    let failNext!: (error: Error) => void;
    const records: AsyncIterable<Rec> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Rec>>((_, reject) => (failNext = reject)),
      }),
    };
    const controller = new AbortController();
    const running = runReconciliation<Rec, { plan: PlanLike }>(records, async () => plan("paid"), { apply: async () => true }, settings({ signal: controller.signal }), Date.now);
    // Abort once the pull is waiting on the source.
    setTimeout(() => controller.abort(), 5);
    const report = await running;
    failNext(new Error("cursor closed"));
    await new Promise((r) => setTimeout(r, 10));
    expect(report).toMatchObject({ stopped: "aborted", sourceError: undefined, failed: [] });
  });
});

// ------------------------------------------------- refund references (v0.1.2)

describe("createRefund never relies on Pivot rejecting a repeated reference", () => {
  async function setup() {
    const fake = new FakePivot({ uniqueRefundReferences: false });
    const { client } = fakeClient({ fake, overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const input = { clientReferenceId: uniqueRef("refund"), paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" as const };
    return { fake, client, session, input };
  }

  it("the fake really accepts a repeated reference when told to", async () => {
    const { fake, input } = await setup();
    const direct = async (key: string) =>
      fake.fetch("https://fake.pivot.test/v1/refunds", {
        method: "POST",
        headers: { authorization: `Bearer ${await tokenOf(fake)}`, "content-type": "application/json", "x-request-id": key },
        body: JSON.stringify({ clientReferenceId: input.clientReferenceId, paymentSessionId: input.paymentSessionId, reason: input.reason, isFullAmount: true }),
      });
    expect((await direct(randomIdempotencyKey())).status).toBe(200);
    expect((await direct(randomIdempotencyKey())).status).toBe(200);
    expect(fake.refunds.size).toBe(2);
  });

  it("by default the fake rejects a repeated reference with 409", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const token = await tokenOf(fake);
    const post = () =>
      fake.fetch("https://fake.pivot.test/v1/refunds", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-request-id": randomIdempotencyKey() },
        body: JSON.stringify({ clientReferenceId: "dupref", paymentSessionId: session.id, reason: "OTHERS", isFullAmount: true }),
      });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(409);
    expect(fake.refunds.size).toBe(1);
  });

  it("a second call with a fresh key (as after 24 h) returns the first refund", async () => {
    const { fake, client, input } = await setup();
    const first = await client.createRefund({ ...input, idempotencyKey: randomIdempotencyKey() });
    const second = await client.createRefund({ ...input, idempotencyKey: randomIdempotencyKey() });
    expect(first.recovered).toBe(false);
    expect(second).toEqual({ refund: expect.objectContaining({ id: first.refund.id }), recovered: true });
    expect(fake.refunds.size).toBe(1);
  });

  it("a lost response retried with a fresh key returns the refund that was made", async () => {
    const { fake, client, input } = await setup();
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-after" } });
    fake.inject({ method: "GET", path: "/v1/refunds", fault: { kind: "network-before" }, times: 2 });
    // Lookup before: fine. Create: lost. Lookup after: fails -> ambiguous.
    await client.createRefund(input).catch(() => undefined);
    const again = await client.createRefund({ ...input, idempotencyKey: randomIdempotencyKey() }).catch((e: unknown) => e);
    // The pre-lookup may also fail; it then sends nothing.
    if (again instanceof Error) expect(again).toMatchObject({ mayHaveSucceeded: false });
    const third = await client.createRefund({ ...input, idempotencyKey: randomIdempotencyKey() });
    expect(third.recovered).toBe(true);
    expect(fake.refunds.size).toBe(1);
  });

  it("an existing failed refund is returned, not replaced: a new attempt needs a new reference", async () => {
    const { fake, client, input } = await setup();
    const { refund } = await client.createRefund(input);
    fake.setRefundStatus(refund.id, "FAILED");
    const again = await client.createRefund({ ...input, idempotencyKey: randomIdempotencyKey() });
    expect(again).toMatchObject({ recovered: true, refund: { id: refund.id, status: "FAILED" } });
    expect(fake.refunds.size).toBe(1);
    const retry = await client.createRefund({ ...input, clientReferenceId: uniqueRef("refund") });
    expect(retry.recovered).toBe(false);
    expect(fake.refunds.size).toBe(2);
  });

  it("an existing refund that does not match the request is a conflict, not a second refund", async () => {
    const { fake, client, input } = await setup();
    await client.createRefund({ ...input, amount: 1000 });
    await expect(client.createRefund({ ...input, amount: 2000, idempotencyKey: randomIdempotencyKey() })).rejects.toBeInstanceOf(PivotConflictError);
    expect(fake.refunds.size).toBe(1);
  });

  it("looks up before creating and logs the reuse", async () => {
    const fake = new FakePivot();
    const entries: string[] = [];
    const { client } = fakeClient({ fake, overrides: { logger: { log: (_level, message) => entries.push(message) } } });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    const input = { clientReferenceId: uniqueRef("refund"), paymentSessionId: session.id, reason: "OTHERS" as const };
    const start = fake.requests.length;
    await client.createRefund(input);
    expect(fake.requests.slice(start).map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/refunds", "POST /v1/refunds"]);
    await client.createRefund(input);
    expect(entries).toContain("pivot refund already exists for this reference; not creating another");
  });
});

async function tokenOf(fake: FakePivot): Promise<string> {
  const res = await fake.fetch("https://fake.pivot.test/v1/access-token", {
    method: "POST",
    headers: { "content-type": "application/json", "x-merchant-id": fake.clientOptions().merchantId, "x-merchant-secret": fake.clientOptions().merchantSecret },
    body: JSON.stringify({ grantType: "client_credentials" }),
  });
  return ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
}
