/**
 * Functional tests of "pivot-adapter/testing": FakePivot behaves like the
 * Pivot API an app talks to, including the failures it can inject.
 */
import { describe, expect, it } from "vitest";
import { PivotClient, PivotNetworkError } from "pivot-adapter";
import { FakePivot } from "pivot-adapter/testing";

const input = (clientReferenceId: string) => ({
  clientReferenceId,
  amount: 10000,
  redirectUrl: { successReturnUrl: "https://s.example/ok", failureReturnUrl: "https://s.example/f", expirationReturnUrl: "https://s.example/e" },
  orderInformation: { productDetails: [{ type: "DIGITAL" as const, name: "T", quantity: 1, price: 10000 }] },
});

describe("FakePivot", () => {
  it("records requests and exposes sessions and refunds", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ ...fake.clientOptions(), retry: { baseDelayMs: 0, maxDelayMs: 0 } });
    const { session } = await client.createPayment(input("fake-1"));
    expect(fake.sessions.get(session.id)?.clientReferenceId).toBe("fake-1");
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /v1/access-token", "POST /v2/payments"]);
    fake.pay(session.id);
    await client.createRefund({ clientReferenceId: "fake-r1", paymentSessionId: session.id, reason: "OTHERS" });
    expect([...fake.refunds.values()].map((r) => r.clientReferenceId)).toEqual(["fake-r1"]);
  });

  it("revokeTokens forces the client to fetch a new token, transparently", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ ...fake.clientOptions(), retry: { baseDelayMs: 0, maxDelayMs: 0 } });
    await client.listPayments();
    fake.revokeTokens();
    await client.listPayments();
    expect(fake.tokensIssued).toBe(2);
  });

  it("injects every fault kind", async () => {
    const fake = new FakePivot();
    const client = new PivotClient({ ...fake.clientOptions(), timeoutMs: 20, retry: { maxRetries: 0 } });
    await client.listPayments(); // token
    fake.inject({ method: "GET", fault: { kind: "network-before" } });
    await expect(client.listPayments()).rejects.toBeInstanceOf(PivotNetworkError);
    fake.inject({ method: "GET", fault: { kind: "status", status: 429, retryAfter: "0" } });
    await expect(client.listPayments()).rejects.toMatchObject({ status: 429 });
    fake.inject({ method: "GET", fault: { kind: "garbled" } });
    await expect(client.listPayments()).rejects.toThrow();
    fake.inject({ method: "GET", fault: { kind: "hang" } });
    await expect(client.listPayments()).rejects.toThrow();
    // network-after and hang with process: the request takes effect although the caller sees a failure.
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
    const retrying = new PivotClient({ ...fake.clientOptions(), retry: { maxRetries: 0 } });
    const { recovered } = await retrying.createPayment(input("fake-2"));
    expect(recovered).toBe(true);
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "hang", process: true } });
    await expect(client.createPayment(input("fake-3"))).resolves.toMatchObject({ recovered: true });
    expect(await client.listPayments()).toMatchObject({ items: expect.any(Array) });
  });

  it("can accept repeated refund references, as Pivot might", async () => {
    const strict = new FakePivot();
    const lax = new FakePivot({ uniqueRefundReferences: false });
    for (const fake of [strict, lax]) {
      const client = new PivotClient({ ...fake.clientOptions(), retry: { baseDelayMs: 0, maxDelayMs: 0 } });
      const { session } = await client.createPayment(input("fake-u"));
      fake.pay(session.id);
      await client.createRefund({ clientReferenceId: "fake-ru", paymentSessionId: session.id, reason: "OTHERS" });
      await client.createRefund({ clientReferenceId: "fake-ru", paymentSessionId: session.id, reason: "OTHERS" });
      expect(fake.refunds.size).toBe(1);
    }
  });
});
