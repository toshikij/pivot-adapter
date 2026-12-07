import { describe, expect, it, vi } from "vitest";
import { PivotClient } from "../src/client.js";
import {
  PivotAmbiguousOutcomeError,
  PivotApiError,
  PivotAuthError,
  PivotCallbackError,
  PivotConfigError,
  PivotConflictError,
  PivotEnvironmentError,
  PivotNetworkError,
  PivotResponseError,
  PivotStateError,
  PivotError,
  PivotTimeoutError,
  PivotValidationError,
} from "../src/errors.js";
import { deriveIdempotencyKey } from "../src/idempotency.js";
import { FakePivot } from "../src/testing/fake-pivot.js";
import { fakeClient, paymentInput, recordingLogger, uniqueRef } from "./helpers.js";

type Transform = (body: Record<string, unknown>, path: string, method: string) => Record<string, unknown>;

/** A client whose responses pass through `transform` (to imitate a misbehaving server). */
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

async function paidSession(client: PivotClient, fake: FakePivot) {
  const { session } = await client.createPayment(paymentInput());
  fake.pay(session.id);
  return session;
}

describe("createPayment", () => {
  it("creates a REDIRECT session with a derived idempotency key and one token", async () => {
    const { client, fake } = fakeClient();
    const input = paymentInput();
    const result = await client.createPayment(input);
    expect(result.recovered).toBe(false);
    expect(result.session).toMatchObject({ clientReferenceId: input.clientReferenceId, status: "REQUIRE_PAYMENT_METHOD", amount: { value: 49000, currency: "IDR" } });
    expect(result.session.paymentUrl).toMatch(/^https:\/\/pay\.fake/);
    const create = fake.requests.find((r) => r.path === "/v2/payments" && r.method === "POST")!;
    expect(create.headers["x-request-id"]).toBe(deriveIdempotencyKey("payments.create", input.clientReferenceId));
    await client.createPayment(paymentInput());
    expect(fake.tokensIssued).toBe(1);
  });

  it("creates an API-mode QRIS session with a charge waiting for the customer", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput({ mode: "API", paymentMethod: { type: "QR" } }));
    expect(session.status).toBe("REQUIRE_ACTION");
    expect(session.chargeDetails[0]!.status).toBe("WAITING_FOR_USER_ACTION");
    expect(session.paymentUrl).toBeUndefined();
  });

  it("does not send anything for invalid input", async () => {
    const { client, fake } = fakeClient();
    await expect(client.createPayment(paymentInput({ amount: 0 }))).rejects.toBeInstanceOf(PivotValidationError);
    expect(fake.requests).toHaveLength(0);
  });

  it("response lost after Pivot created it: the retry with the same key returns the original", async () => {
    const { client, fake } = fakeClient();
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    const input = paymentInput();
    const result = await client.createPayment(input);
    expect(result.recovered).toBe(false);
    expect(fake.sessions.size).toBe(1);
    const creates = fake.requests.filter((r) => r.method === "POST" && r.path === "/v2/payments");
    expect(creates).toHaveLength(2);
    expect(creates[0]!.headers["x-request-id"]).toBe(creates[1]!.headers["x-request-id"]);
  });

  it.each([
    ["network drop after processing", { kind: "network-after" }],
    ["503 after processing", { kind: "status", status: 503, process: true }],
    ["500 after processing", { kind: "status", status: 500, process: true }],
    ["garbled 200", { kind: "garbled" }],
  ] as const)("%s with no retries left is recovered by lookup", async (_, fault) => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    fake.inject({ method: "POST", path: "/v2/payments", fault });
    const input = paymentInput();
    const result = await client.createPayment(input);
    expect(result.recovered).toBe(true);
    expect(result.session.clientReferenceId).toBe(input.clientReferenceId);
    expect(fake.sessions.size).toBe(1);
  });

  it("a timeout after processing is recovered by lookup", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 }, timeoutMs: 20 } });
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "hang", process: true } });
    const result = await client.createPayment(paymentInput());
    expect(result.recovered).toBe(true);
  });

  it("a timeout before processing rethrows the timeout; a retry then creates exactly one session", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 }, timeoutMs: 20 } });
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "hang" } });
    const input = paymentInput();
    const error = await client.createPayment(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotTimeoutError);
    expect((error as PivotTimeoutError).mayHaveSucceeded).toBe(true);
    expect(fake.sessions.size).toBe(0);
    const again = await client.createPayment(input);
    expect(again.recovered).toBe(false);
    expect(fake.sessions.size).toBe(1);
  });

  it("a drop before Pivot saw the request is rethrown after the lookup finds nothing", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-before" } });
    await expect(client.createPayment(paymentInput())).rejects.toBeInstanceOf(PivotNetworkError);
    expect(fake.sessions.size).toBe(0);
    expect(fake.requests.filter((r) => r.method === "GET" && r.path === "/v2/payments")).toHaveLength(1);
  });

  it("when the lookup also fails, the outcome is reported as ambiguous", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    fake.inject({ method: "GET", path: "/v2/payments", fault: { kind: "network-before" } });
    const input = paymentInput();
    const error = (await client.createPayment(input).catch((e: unknown) => e)) as PivotAmbiguousOutcomeError;
    expect(error).toBeInstanceOf(PivotAmbiguousOutcomeError);
    expect(error).toMatchObject({ operation: "payments.create", clientReferenceId: input.clientReferenceId, mayHaveSucceeded: true });
    expect(error.cause).toBeInstanceOf(PivotNetworkError);
    expect(error.lookupError).toBeInstanceOf(PivotNetworkError);
    // Retrying later is safe: still exactly one session.
    const later = await client.createPayment(input);
    expect(fake.sessions.size).toBe(1);
    expect(later.session.id).toBe([...fake.sessions.keys()][0]);
  });

  it("the same reference and amount again returns the existing session", async () => {
    const { client, fake } = fakeClient();
    const input = paymentInput();
    const first = await client.createPayment(input);
    const second = await client.createPayment({ ...input, idempotencyKey: "differentkey00000000" });
    expect(second).toEqual({ session: expect.objectContaining({ id: first.session.id }), recovered: true });
    expect(fake.sessions.size).toBe(1);
  });

  it("the same reference with a different amount is a conflict (idempotency key reuse)", async () => {
    const { client, fake } = fakeClient();
    const input = paymentInput();
    await client.createPayment(input);
    await expect(client.createPayment({ ...input, amount: 50000 })).rejects.toThrow(PivotConflictError);
    await expect(client.createPayment({ ...input, amount: 50000, idempotencyKey: "anotherkey0000000000" })).rejects.toThrow(/belongs to a session for IDR 49000/);
    expect(fake.sessions.size).toBe(1);
  });

  it("a 409 for a reference Pivot cannot find is rethrown", async () => {
    const { client, fake } = fakeClient();
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "status", status: 409, code: "duplicate_error" } });
    const error = (await client.createPayment(paymentInput()).catch((e: unknown) => e)) as PivotApiError;
    expect(error).toBeInstanceOf(PivotApiError);
    expect(error.code).toBe("duplicate_error");
  });

  it("ten concurrent creates for one order make exactly one session", async () => {
    const { client, fake } = fakeClient();
    const input = paymentInput();
    const results = await Promise.all(Array.from({ length: 10 }, () => client.createPayment(input)));
    expect(new Set(results.map((r) => r.session.id)).size).toBe(1);
    expect(fake.sessions.size).toBe(1);
  });

  it("does not look up after a definite rejection", async () => {
    const { client, fake } = fakeClient();
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "status", status: 400, code: "api_validation_error" } });
    await expect(client.createPayment(paymentInput())).rejects.toMatchObject({ status: 400, mayHaveSucceeded: false });
    expect(fake.requests.some((r) => r.method === "GET")).toBe(false);
  });

  it("refuses a response for another reference or amount", async () => {
    const fake = new FakePivot();
    const wrongRef = tamperedClient(fake, (b, path, method) =>
      method === "POST" && path === "/v2/payments" ? { ...b, data: { ...(b.data as object), clientReferenceId: "someone-else" } } : b,
    );
    await expect(wrongRef.createPayment(paymentInput())).rejects.toThrow(/expected order-/);
    const wrongAmount = tamperedClient(fake, (b, path, method) =>
      method === "POST" && path === "/v2/payments" ? { ...b, data: { ...(b.data as object), amount: { value: 1, currency: "IDR" } } } : b,
    );
    await expect(wrongAmount.createPayment(paymentInput())).rejects.toThrow(PivotConflictError);
  });

  it("logs a recovery, and a broken logger does not break it", async () => {
    const { logger, entries } = recordingLogger();
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 }, logger } });
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    await client.createPayment(paymentInput());
    expect(entries.some((e) => e.message === "pivot payment session recovered by lookup" && e.level === "warn")).toBe(true);
    const broken = fakeClient({
      overrides: {
        retry: { maxRetries: 0 },
        logger: {
          log: () => {
            throw new Error("x");
          },
        },
      },
    });
    broken.fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    expect((await broken.client.createPayment(paymentInput())).recovered).toBe(true);
  });
});

describe("authentication", () => {
  it("refreshes the token before it expires", async () => {
    let now = 1_000_000;
    const fake = new FakePivot({ tokenTtlSeconds: 900, now: () => now });
    const { client } = fakeClient({ fake, overrides: { now: () => now } });
    await client.listPayments();
    now += 839_000;
    await client.listPayments();
    expect(fake.tokensIssued).toBe(1);
    now += 2_000;
    await client.listPayments();
    expect(fake.tokensIssued).toBe(2);
  });

  it("recovers from a revoked token once", async () => {
    const { client, fake } = fakeClient();
    await client.listPayments();
    fake.revokeTokens();
    await client.listPayments();
    expect(fake.tokensIssued).toBe(2);
  });

  it("bad credentials surface as PivotAuthError without sending the request", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ ...fake.clientOptions(), merchantSecret: "wrong", sleep: async () => undefined });
    const error = await client.createPayment(paymentInput()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotAuthError);
    expect((error as PivotAuthError).mayHaveSucceeded).toBe(false);
    expect((error as PivotAuthError).cause).toBeInstanceOf(PivotApiError);
    expect(fake.requests.every((r) => r.path === "/v1/access-token")).toBe(true);
  });
});

describe("reading payments", () => {
  it("gets, finds, lists and maps state", async () => {
    const { client, fake } = fakeClient();
    const a = await client.createPayment(paymentInput());
    await client.createPayment(paymentInput());
    expect((await client.getPayment(a.session.id)).id).toBe(a.session.id);
    expect((await client.findPaymentByClientReferenceId(a.session.clientReferenceId))?.id).toBe(a.session.id);
    expect(await client.findPaymentByClientReferenceId(uniqueRef())).toBeNull();
    const page = await client.listPayments({ page: 1, perPage: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.pagination).toEqual({ page: 1, perPage: 1, totalItems: 2, totalPages: 2 });
    expect(fake.requests.at(-1)!.query).toEqual({ page: "1", perPage: "1" });
    expect(await client.getPaymentState(a.session.id)).toMatchObject({ outcome: "pending", isFinal: false, session: { id: a.session.id } });
    fake.pay(a.session.id);
    expect(await client.getPaymentState(a.session.id)).toMatchObject({ outcome: "paid", isFinal: true, paidAmount: { value: 49000, currency: "IDR" } });
  });

  it("a missing session is a 404 API error", async () => {
    const { client } = fakeClient();
    await expect(client.getPayment("does-not-exist")).rejects.toMatchObject({ status: 404, code: "resource_missing" });
    await expect(client.getPayment("bad id")).rejects.toBeInstanceOf(PivotValidationError);
  });

  it("refuses a session with a different id than requested", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const { session } = await client.createPayment(paymentInput());
    const bad = tamperedClient(fake, (b, _p, method) => (method === "GET" ? { ...b, data: { ...(b.data as object), id: "other" } } : b));
    await expect(bad.getPayment(session.id)).rejects.toBeInstanceOf(PivotConflictError);
  });

  it("filters lookups client-side and refuses duplicates", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const a = await client.createPayment(paymentInput());
    await client.createPayment(paymentInput());
    // A server that ignores the filter returns every session.
    const ignoresFilter = tamperedClient(fake, (b, path, method) => {
      if (method === "GET" && path === "/v2/payments") return { ...b, data: [...fake.sessions.values()] };
      return b;
    });
    expect((await ignoresFilter.findPaymentByClientReferenceId(a.session.clientReferenceId))?.id).toBe(a.session.id);
    const duplicates = tamperedClient(fake, (b, path, method) => {
      if (method === "GET" && path === "/v2/payments") return { ...b, data: [fake.sessions.get(a.session.id), { ...fake.sessions.get(a.session.id), id: "dup" }] };
      return b;
    });
    await expect(duplicates.findPaymentByClientReferenceId(a.session.clientReferenceId)).rejects.toThrow("2 payment sessions");
  });

  it("finds charges by reference", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const charges = await client.findChargesByClientReferenceId(session.clientReferenceId);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.status).toBe("SUCCESS");
    expect(await client.findChargesByClientReferenceId(uniqueRef())).toEqual([]);
  });
});

describe("cancelPayment", () => {
  it("cancels an unpaid session", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const cancelled = await client.cancelPayment(session.id, "VOID_SESSION");
    expect(cancelled).toMatchObject({ status: "CANCELLED", cancellationReason: "VOID_SESSION" });
  });

  it("is idempotent: cancelling again (even with another reason) returns the cancelled session", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    await client.cancelPayment(session.id, "VOID_SESSION");
    expect((await client.cancelPayment(session.id, "VOID_SESSION")).status).toBe("CANCELLED");
    expect((await client.cancelPayment(session.id, "REQUESTED_BY_CUSTOMER")).status).toBe("CANCELLED");
  });

  it("a lost cancel response is recovered", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput());
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "network-after" } });
    expect((await client.cancelPayment(session.id, "VOID_SESSION")).status).toBe("CANCELLED");
  });

  it("cancelling a paid session fails definitively, with the paid session", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const error = (await client.cancelPayment(session.id, "VOID_SESSION").catch((e: unknown) => e)) as PivotStateError;
    expect(error).toBeInstanceOf(PivotStateError);
    expect(error.mayHaveSucceeded).toBe(false);
    expect((error.session as { status: string }).status).toBe("PAID");
    expect((error.cause as PivotApiError).status).toBe(422);
  });

  it("a lost cancel response on a session the customer paid meanwhile is reported definitively", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id);
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "network-before" } });
    const error = (await client.cancelPayment(session.id, "VOID_SESSION").catch((e: unknown) => e)) as PivotStateError;
    expect(error).toBeInstanceOf(PivotStateError);
    expect(error.mayHaveSucceeded).toBe(false);
  });

  it("a lost cancel response while the session is still open stays ambiguous (the cancel may still land)", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 }, timeoutMs: 20 } });
    const { session } = await client.createPayment(paymentInput());
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "hang" } });
    const error = (await client.cancelPayment(session.id, "VOID_SESSION").catch((e: unknown) => e)) as PivotError;
    expect(error.mayHaveSucceeded).toBe(true);
    expect(error).not.toBeInstanceOf(PivotStateError);
  });

  it("ambiguous when the cancel and the lookup both fail", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput());
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "network-after" } });
    fake.inject({ method: "GET", path: `/v2/payments/${session.id}`, fault: { kind: "network-before" } });
    await expect(client.cancelPayment(session.id, "VOID_SESSION")).rejects.toBeInstanceOf(PivotAmbiguousOutcomeError);
  });

  it("a definite rejection whose lookup fails rethrows the rejection", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput());
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "status", status: 422, code: "api_validation_error" } });
    fake.inject({ method: "GET", path: `/v2/payments/${session.id}`, fault: { kind: "network-before" } });
    await expect(client.cancelPayment(session.id, "VOID_SESSION")).rejects.toMatchObject({ status: 422 });
  });

  it("does not look up after an unrelated error", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    fake.inject({ method: "POST", path: /\/cancel$/, fault: { kind: "status", status: 403, code: "forbidden_access" } });
    const before = fake.requests.length;
    await expect(client.cancelPayment(session.id, "VOID_SESSION")).rejects.toMatchObject({ status: 403 });
    expect(fake.requests.slice(before).every((r) => r.method === "POST")).toBe(true);
    await expect(client.cancelPayment(session.id, "NOPE" as never)).rejects.toBeInstanceOf(PivotValidationError);
  });
});

describe("confirmPayment and capturePayment", () => {
  const confirmInput = { paymentMethod: { type: "QR" as const }, paymentMethodOptions: {} };

  it("confirms a session created with autoConfirm false", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    expect(session.status).toBe("REQUIRE_CONFIRMATION");
    const confirmed = await client.confirmPayment(session.id, confirmInput);
    expect(confirmed.status).toBe("REQUIRE_ACTION");
  });

  it("a lost confirm response is recovered when the method matches", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const { session } = await client.createPayment(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    fake.inject({ method: "POST", path: /\/confirm$/, fault: { kind: "network-after" } });
    expect((await client.confirmPayment(session.id, confirmInput)).status).toBe("REQUIRE_ACTION");
  });

  it("confirming with another method after a confirm is rethrown", async () => {
    const { client } = fakeClient();
    const { session } = await client.createPayment(paymentInput({ mode: "API", autoConfirm: false, paymentMethod: { type: "QR" } }));
    await client.confirmPayment(session.id, confirmInput);
    await expect(client.confirmPayment(session.id, { paymentMethod: { type: "EWALLET" }, paymentMethodOptions: {} })).rejects.toBeInstanceOf(PivotApiError);
  });

  it("derives the key of a full capture, and needs one per partial capture", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const full = await client.capturePayment(session.id, { releaseRemainingAmount: true });
    expect(full).toMatchObject({ status: "PENDING", amount: { value: 49000, currency: "IDR" } });
    await expect(client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 1000 })).rejects.toThrow(/idempotencyKey: is required for a partial capture/);
    // Two partial captures of the same amount are two captures.
    const first = await client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 1000, idempotencyKey: "capture1aaaaaaaaaaaa" });
    const second = await client.capturePayment(session.id, { releaseRemainingAmount: false, amount: 1000, idempotencyKey: "capture2aaaaaaaaaaaa" });
    expect(first.id).not.toBe(second.id);
    const keys = fake.requests.filter((r) => r.path.endsWith("/capture")).map((r) => r.headers["x-request-id"]);
    expect(keys).toEqual([deriveIdempotencyKey("payments.capture", `${session.id}:full`), "capture1aaaaaaaaaaaa", "capture2aaaaaaaaaaaa"]);
  });
});

describe("simulatePayment", () => {
  it("pays or expires a session in the sandbox", async () => {
    const { client } = fakeClient();
    const a = await client.createPayment(paymentInput({ mode: "API", paymentMethod: { type: "QR" } }));
    expect(await client.simulatePayment({ paymentSessionId: a.session.id, chargeStatus: "SUCCESS" })).toBe(true);
    expect((await client.getPaymentState(a.session.id)).outcome).toBe("paid");
    const b = await client.createPayment(paymentInput({ mode: "API", paymentMethod: { type: "QR" } }));
    await client.simulatePayment({ paymentSessionId: b.session.id, chargeStatus: "EXPIRED" });
    expect((await client.getPaymentState(b.session.id)).outcome).toBe("expired");
  });

  it("refuses to run in production without sending anything", async () => {
    const fetch = vi.fn();
    const client = new PivotClient({ environment: "production", merchantId: "m", merchantSecret: "s", fetch });
    await expect(client.simulatePayment({ paymentSessionId: "s", chargeStatus: "SUCCESS" })).rejects.toBeInstanceOf(PivotEnvironmentError);
    expect(fetch).not.toHaveBeenCalled();
    expect(client.environment).toBe("production");
  });
});

describe("syncPayment", () => {
  it("plans fulfilment once, by reference or by id", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const pending = await client.syncPayment({ clientReferenceId: session.clientReferenceId, current: "pending", amount: 49000 });
    expect(pending.plan?.decision.action).toBe("noop");
    fake.pay(session.id);
    const paid = await client.syncPayment({ paymentSessionId: session.id, clientReferenceId: session.clientReferenceId, current: "pending", amount: "49000", currency: "IDR" });
    expect(paid.plan).toMatchObject({ shouldFulfil: true, decision: { action: "apply", next: "paid" } });
    const again = await client.syncPayment({ paymentSessionId: session.id, clientReferenceId: session.clientReferenceId, current: "paid", amount: 49000 });
    expect(again.plan?.shouldFulfil).toBe(false);
  });

  it("detects an underpayment", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    fake.pay(session.id, 40000);
    const result = await client.syncPayment({ clientReferenceId: session.clientReferenceId, current: "pending", amount: 49000 });
    expect(result.plan).toMatchObject({ mismatch: "underpaid", shouldFulfil: false, needsAttention: true });
  });

  it("returns nulls when Pivot has no session", async () => {
    const { client } = fakeClient();
    expect(await client.syncPayment({ clientReferenceId: uniqueRef(), current: "pending", amount: 1 })).toEqual({ session: null, plan: null });
  });

  it("validates input", async () => {
    const { client } = fakeClient();
    await expect(client.syncPayment({ clientReferenceId: "bad ref", current: "pending", amount: 1 })).rejects.toBeInstanceOf(PivotValidationError);
    await expect(client.syncPayment({ clientReferenceId: "ok", current: "pending", amount: "1.5" })).rejects.toBeInstanceOf(PivotValidationError);
  });
});

describe("refunds", () => {
  it("creates a full refund and reads it back", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const ref = uniqueRef("refund");
    const { refund, recovered } = await client.createRefund({ clientReferenceId: ref, paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" });
    expect(recovered).toBe(false);
    expect(refund).toMatchObject({ clientReferenceId: ref, status: "PENDING", amount: { value: 49000, currency: "IDR" }, isFullAmount: true });
    expect(fake.requests.at(-1)!.headers["x-request-id"]).toBe(deriveIdempotencyKey("refunds.create", ref));
    expect((await client.getRefund(refund.id)).id).toBe(refund.id);
    expect((await client.findRefundByClientReferenceId(ref))?.id).toBe(refund.id);
    expect(await client.findRefundByClientReferenceId(uniqueRef())).toBeNull();
    expect((await client.listRefunds({ perPage: 10 })).items).toHaveLength(1);
  });

  it("creates a partial refund on a charge", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const chargeId = (await client.getPayment(session.id)).chargeDetails[0]!.id;
    const { refund } = await client.createRefund({ clientReferenceId: uniqueRef("refund"), chargeId, amount: 500, reason: "DUPLICATE" });
    expect(refund.amount).toEqual({ value: 500, currency: "IDR" });
  });

  it("a lost refund response is recovered, never refunded twice", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const session = await paidSession(client, fake);
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-after" } });
    const input = { clientReferenceId: uniqueRef("refund"), paymentSessionId: session.id, reason: "REQUESTED_BY_CUSTOMER" as const };
    expect((await client.createRefund(input)).recovered).toBe(true);
    expect((await client.createRefund(input)).refund.clientReferenceId).toBe(input.clientReferenceId);
    expect(fake.refunds.size).toBe(1);
  });

  it("ambiguous when the refund and its lookup both fail", async () => {
    const fake = new FakePivot();
    let refundLookups = 0;
    const client = new PivotClient({
      ...fake.clientOptions(),
      retry: { maxRetries: 0 },
      sleep: async () => undefined,
      // The lookup before the create succeeds; the one after the lost response fails.
      fetch: async (url, init) => {
        if ((init.method ?? "GET") === "GET" && new URL(url).pathname === "/v1/refunds" && ++refundLookups === 2) throw new TypeError("fetch failed");
        return fake.fetch(url, init);
      },
    });
    const session = await paidSession(client, fake);
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-after" } });
    await expect(client.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" })).rejects.toBeInstanceOf(
      PivotAmbiguousOutcomeError,
    );
    expect(refundLookups).toBe(2);
    expect(fake.refunds.size).toBe(1);
  });

  it("a failed lookup before the create sends nothing", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const session = await paidSession(client, fake);
    fake.inject({ method: "GET", path: "/v1/refunds", fault: { kind: "network-before" } });
    const error = await client.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PivotNetworkError);
    expect(error).toMatchObject({ mayHaveSucceeded: false });
    expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/refunds")).toHaveLength(0);
    expect(fake.refunds.size).toBe(0);
  });

  it("a dropped refund that never reached Pivot is rethrown", async () => {
    const { client, fake } = fakeClient({ overrides: { retry: { maxRetries: 0 } } });
    const session = await paidSession(client, fake);
    fake.inject({ method: "POST", path: "/v1/refunds", fault: { kind: "network-before" } });
    await expect(client.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" })).rejects.toBeInstanceOf(PivotNetworkError);
    expect(fake.refunds.size).toBe(0);
  });

  it("refuses to reuse a refund reference for a different amount or a different payment", async () => {
    const { client, fake } = fakeClient();
    const s1 = await paidSession(client, fake);
    const s2 = await paidSession(client, fake);
    const ref = uniqueRef("refund");
    await client.createRefund({ clientReferenceId: ref, paymentSessionId: s1.id, amount: 1000, reason: "OTHERS" });
    const other = { idempotencyKey: "freshkey000000000000" };
    await expect(client.createRefund({ clientReferenceId: ref, paymentSessionId: s1.id, amount: 2000, reason: "OTHERS", ...other })).rejects.toThrow("is not for IDR 2000");
    await expect(client.createRefund({ clientReferenceId: ref, paymentSessionId: s1.id, reason: "OTHERS", ...other })).rejects.toThrow("not a full refund");
    await expect(client.createRefund({ clientReferenceId: ref, paymentSessionId: s2.id, amount: 1000, reason: "OTHERS", ...other })).rejects.toThrow(PivotConflictError);
    await expect(client.createRefund({ clientReferenceId: ref, chargeId: "not-the-charge", amount: 1000, reason: "OTHERS", ...other })).rejects.toThrow(PivotConflictError);
    expect(fake.refunds.size).toBe(1);
    // The same request again is fine.
    expect((await client.createRefund({ clientReferenceId: ref, paymentSessionId: s1.id, amount: 1000, reason: "OTHERS", ...other })).recovered).toBe(true);
  });

  it("a refund with no amount on the server is a conflict for a partial request", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const session = await paidSession(client, fake);
    const noAmount = tamperedClient(fake, (b, path, method) => (method === "POST" && path === "/v1/refunds" ? { ...b, data: { ...(b.data as object), amount: null } } : b));
    await expect(noAmount.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, amount: 1, reason: "OTHERS" })).rejects.toThrow(PivotConflictError);
  });

  it("refunding an unpaid payment is rejected without a lookup", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    await expect(client.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" })).rejects.toMatchObject({ status: 422 });
    expect(fake.requests.at(-1)!.method).toBe("POST");
  });

  it("refuses inconsistent refund reads", async () => {
    const fake = new FakePivot();
    const { client } = fakeClient({ fake });
    const session = await paidSession(client, fake);
    const ref = uniqueRef("r");
    const { refund } = await client.createRefund({ clientReferenceId: ref, paymentSessionId: session.id, reason: "OTHERS" });
    const wrongId = tamperedClient(fake, (b, _p, method) => (method === "GET" ? { ...b, data: { ...(b.data as object), id: "x" } } : b));
    await expect(wrongId.getRefund(refund.id)).rejects.toBeInstanceOf(PivotConflictError);
    const dup = tamperedClient(fake, (b, path, method) => (method === "GET" && path === "/v1/refunds" ? { ...b, data: [refund, { ...refund, id: "x" }] } : b));
    await expect(dup.findRefundByClientReferenceId(ref)).rejects.toThrow("2 refunds");
  });
});

describe("handleCallback", () => {
  it("acts on the API state, not on what the callback claims", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    // Forged: claims PAID while Pivot says the session is unpaid.
    const forged = fake.callback("PAYMENT.PAID", session.id);
    const body = JSON.parse(forged.body) as { data: Record<string, unknown> };
    body.data.status = "PAID";
    const result = await client.handleCallback({ headers: forged.headers, body: JSON.stringify(body) });
    expect(result).toMatchObject({ kind: "payment", event: "PAYMENT.PAID", state: { outcome: "pending" } });
  });

  it("confirms a real payment", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const result = await client.handleCallback(fake.callback("PAYMENT.PAID", session.id));
    expect(result).toMatchObject({ kind: "payment", state: { outcome: "paid", isFinal: true } });
  });

  it("confirms refunds and passes unknown events through", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const { refund } = await client.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" });
    fake.setRefundStatus(refund.id, "SUCCESS");
    expect(await client.handleCallback(fake.callback("REFUND.SUCCESS", refund.id))).toMatchObject({ kind: "refund", state: { outcome: "succeeded" } });
    const unknown = await client.handleCallback({ headers: { "x-api-key": fake.callbackApiKey }, body: JSON.stringify({ event: "PAYOUT.DONE", data: { id: "p" } }) });
    expect(unknown).toEqual({ kind: "unknown", event: "PAYOUT.DONE", data: { id: "p" } });
  });

  it("rejects a callback with the wrong key before calling Pivot", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const before = fake.requests.length;
    const error = (await client.handleCallback(fake.callback("PAYMENT.PAID", session.id, "wrong")).catch((e: unknown) => e)) as PivotCallbackError;
    expect(error).toBeInstanceOf(PivotCallbackError);
    expect(error.httpStatus).toBe(401);
    expect(fake.requests.length).toBe(before);
  });

  it("rejects a callback whose reference does not match the API", async () => {
    const { client, fake } = fakeClient();
    const session = await paidSession(client, fake);
    const cb = fake.callback("PAYMENT.PAID", session.id);
    const body = JSON.parse(cb.body) as { data: Record<string, unknown> };
    body.data.clientReferenceId = "someone-else";
    await expect(client.handleCallback({ headers: cb.headers, body: JSON.stringify(body) })).rejects.toBeInstanceOf(PivotConflictError);
    const { refund } = await client.createRefund({ clientReferenceId: uniqueRef("r"), paymentSessionId: session.id, reason: "OTHERS" });
    const rcb = fake.callback("REFUND.PENDING", refund.id);
    const rbody = JSON.parse(rcb.body) as { data: Record<string, unknown> };
    rbody.data.clientReferenceId = "other";
    await expect(client.handleCallback({ headers: rcb.headers, body: JSON.stringify(rbody) })).rejects.toBeInstanceOf(PivotConflictError);
  });

  it("a callback for a session Pivot does not know fails with 404", async () => {
    const { client, fake } = fakeClient();
    const { session } = await client.createPayment(paymentInput());
    const cb = fake.callback("PAYMENT.PAID", session.id);
    fake.sessions.delete(session.id);
    await expect(client.handleCallback(cb)).rejects.toMatchObject({ status: 404 });
  });

  it("needs callbackApiKey", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ ...fake.clientOptions(), callbackApiKey: undefined });
    expect(() => client.verifyCallback({ headers: {}, body: "{}" })).toThrow(PivotConfigError);
    await expect(client.handleCallback({ headers: {}, body: "{}" })).rejects.toBeInstanceOf(PivotConfigError);
  });

  it("verifyCallback parses without calling Pivot", () => {
    const fake = new FakePivot();
    const client = new PivotClient(fake.clientOptions());
    expect(client.verifyCallback({ headers: { "x-api-key": fake.callbackApiKey }, body: JSON.stringify({ event: "X", data: {} }) }).kind).toBe("unknown");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("abort signals", () => {
  it("passes the caller's signal through every call", async () => {
    const { client, fake } = fakeClient();
    const controller = new AbortController();
    const { session } = await client.createPayment(paymentInput());
    controller.abort();
    const opts = { signal: controller.signal };
    const calls = [
      client.getPayment(session.id, opts),
      client.findPaymentByClientReferenceId(session.clientReferenceId, opts),
      client.listPayments(undefined, opts),
      client.listRefunds(undefined, opts),
      client.getRefund("r1", opts),
      client.findRefundByClientReferenceId("r1", opts),
      client.findChargesByClientReferenceId("r1", opts),
      client.simulatePayment({ paymentSessionId: session.id, chargeStatus: "SUCCESS" }, opts),
      client.capturePayment(session.id, { releaseRemainingAmount: true }, opts),
    ];
    for (const call of calls) await expect(call).rejects.toMatchObject({ name: "PivotAbortError" });
    expect(fake.requests.filter((r) => r.path !== "/v1/access-token")).toHaveLength(1);
  });
});

describe("unexpected response shapes", () => {
  it("a 2xx payment session that fails validation is looked up", async () => {
    const fake = new FakePivot();
    const bad = tamperedClient(fake, (b, path, method) => (method === "POST" && path === "/v2/payments" ? { ...b, data: { nonsense: true } } : b));
    const result = await bad.createPayment(paymentInput());
    expect(result.recovered).toBe(true);
  });

  it("a malformed list is a PivotResponseError", async () => {
    const fake = new FakePivot();
    const bad = tamperedClient(fake, (b, path) => (path === "/v2/payments" ? { ...b, data: "nope" } : b));
    await expect(bad.listPayments()).rejects.toBeInstanceOf(PivotResponseError);
  });
});
