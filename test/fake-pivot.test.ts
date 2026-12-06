import { describe, expect, it } from "vitest";
import { FakePivot } from "../src/testing/index.js";

async function token(fake: FakePivot): Promise<string> {
  const res = await fake.fetch(`${fake.baseUrl}/v1/access-token`, {
    method: "POST",
    headers: { "x-merchant-id": fake.merchantId, "x-merchant-secret": fake.merchantSecret },
  });
  return ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
}

async function call(fake: FakePivot, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const t = await token(fake);
  const init: RequestInit = { method, headers: { authorization: `Bearer ${t}`, ...extra } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fake.fetch(`${fake.baseUrl}${path}`, init);
  return { status: res.status, headers: res.headers, body: (await res.json()) as { code: string; data: any; pagination?: any } };
}

const create = (fake: FakePivot, ref: string, extra: Record<string, unknown> = {}) =>
  call(fake, "POST", "/v2/payments", { clientReferenceId: ref, amount: { value: 1000, currency: "IDR" }, ...extra });

describe("FakePivot", () => {
  it("refuses unknown merchants and bad or missing bearer tokens", async () => {
    const fake = new FakePivot();
    const bad = await fake.fetch(`${fake.baseUrl}/v1/access-token`, { method: "POST", headers: { "x-merchant-id": "x", "x-merchant-secret": "y" } });
    expect(bad.status).toBe(401);
    expect((await fake.fetch(`${fake.baseUrl}/v2/payments`, {} as RequestInit)).status).toBe(401);
    expect((await fake.fetch(`${fake.baseUrl}/v2/payments`, { headers: { authorization: "Basic abc" } })).status).toBe(401);
    expect(fake.requests[1]).toMatchObject({ method: "GET", body: undefined });
  });

  it("expires tokens by its clock", async () => {
    let now = 1_000_000;
    const fake = new FakePivot({ tokenTtlSeconds: 10, now: () => now });
    const t = await token(fake);
    const get = () => fake.fetch(`${fake.baseUrl}/v2/payments`, { headers: { authorization: `Bearer ${t}` } });
    expect((await get()).status).toBe(200);
    now += 10_000;
    expect((await get()).status).toBe(401);
  });

  it("throws for helpers on unknown ids", () => {
    const fake = new FakePivot();
    expect(() => fake.pay("nope")).toThrow("No session nope");
    expect(() => fake.expire("nope")).toThrow("No session nope");
    expect(() => fake.fail("nope")).toThrow("No session nope");
    expect(() => fake.setRefundStatus("nope", "SUCCESS")).toThrow("No refund nope");
    expect(() => fake.callback("PAYMENT.PAID", "nope")).toThrow("No session or refund nope");
  });

  it("expires sessions with and without charges, and fails them with CHARGE_FAILED", async () => {
    const fake = new FakePivot();
    const a = (await create(fake, "a")).body.data;
    expect(fake.expire(a.id)).toMatchObject({ status: "EXPIRED", chargeDetails: [] });
    const b = (await create(fake, "b", { paymentMethod: { type: "QR" } })).body.data;
    expect(b.chargeDetails).toHaveLength(1);
    expect(fake.expire(b.id).chargeDetails).toEqual([expect.objectContaining({ status: "EXPIRED" })]);
    const c = (await create(fake, "c")).body.data;
    expect(fake.fail(c.id)).toMatchObject({ status: "CANCELLED", cancellationReason: "CHARGE_FAILED", chargeDetails: [expect.objectContaining({ status: "FAILED" })] });
  });

  it("answers 404 for unknown routes and resources", async () => {
    const fake = new FakePivot();
    const s = (await create(fake, "r")).body.data;
    expect((await call(fake, "GET", "/v9/unknown")).body.code).toBe("not_found");
    expect((await call(fake, "PUT", "/v2/payments")).body.code).toBe("resource_missing");
    expect((await call(fake, "GET", "/v2/payments/missing")).body.code).toBe("resource_missing");
    expect((await call(fake, "POST", `/v2/payments/${s.id}/unknown`, {})).body.code).toBe("not_found");
    expect((await call(fake, "PUT", "/v1/refunds")).body.code).toBe("resource_missing");
    expect((await call(fake, "GET", "/v1/refunds/missing")).status).toBe(404);
    expect((await call(fake, "POST", "/v2/payments/simulations", { paymentSessionId: "missing", chargeStatus: "SUCCESS" })).status).toBe(404);
  });

  it("simulates success and failure", async () => {
    const fake = new FakePivot();
    const a = (await create(fake, "a")).body.data;
    const b = (await create(fake, "b")).body.data;
    expect((await call(fake, "POST", "/v2/payments/simulations", { paymentSessionId: a.id, chargeStatus: "SUCCESS" })).body.data).toEqual({ updated: "true" });
    await call(fake, "POST", "/v2/payments/simulations", { paymentSessionId: b.id, chargeStatus: "EXPIRED" });
    expect(fake.sessions.get(a.id)?.status).toBe("PAID");
    expect(fake.sessions.get(b.id)?.status).toBe("EXPIRED");
  });

  it("refuses to confirm a session that is not waiting for confirmation", async () => {
    const fake = new FakePivot();
    const s = (await create(fake, "x")).body.data;
    fake.pay(s.id);
    const r = await call(fake, "POST", `/v2/payments/${s.id}/confirm`, { paymentMethod: { type: "QR" } });
    expect(r.status).toBe(422);
  });

  it("lists charges, skipping sessions without charges", async () => {
    const fake = new FakePivot();
    await create(fake, "none");
    const paid = (await create(fake, "paid")).body.data;
    fake.pay(paid.id);
    expect((await call(fake, "GET", "/v2/charges?clientReferenceId=paid")).body.data).toHaveLength(1);
    expect((await call(fake, "GET", "/v2/charges?clientReferenceId=none")).body.data).toEqual([]);
  });

  it("pages lists with defaults and explicit values", async () => {
    const fake = new FakePivot();
    for (const ref of ["a", "b", "c"]) await create(fake, ref);
    expect((await call(fake, "GET", "/v2/payments")).body.pagination).toEqual({ page: 1, perPage: 20, totalItems: 3, totalPages: 1 });
    const second = await call(fake, "GET", "/v2/payments?page=2&perPage=2");
    expect(second.body.data).toHaveLength(1);
    expect(second.body.pagination).toEqual({ page: 2, perPage: 2, totalItems: 3, totalPages: 2 });
  });

  it("refunds by chargeId, and tolerates a paid session without charges", async () => {
    const fake = new FakePivot();
    await create(fake, "unpaid");
    const s = (await create(fake, "paid")).body.data;
    const chargeId = fake.pay(s.id).chargeDetails?.[0]?.id;
    const byCharge = await call(fake, "POST", "/v1/refunds", { clientReferenceId: "r1", chargeId, isFullAmount: true });
    expect(byCharge.body.data).toMatchObject({ paymentSessionId: s.id, chargeId, amount: { value: "1000.00", currency: "IDR" } });

    const odd = (await create(fake, "odd")).body.data;
    const stored = fake.sessions.get(odd.id)!;
    stored.status = "PAID";
    const partial = await call(fake, "POST", "/v1/refunds", { clientReferenceId: "r2", paymentSessionId: odd.id, isFullAmount: false, amount: { value: "250", currency: "IDR" } });
    expect(partial.body.data).toMatchObject({ chargeId: null, amount: { value: "250.00", currency: "IDR" } });
    expect(fake.setRefundStatus(partial.body.data.id, "SUCCESS").status).toBe("SUCCESS");
    expect(JSON.parse(fake.callback("REFUND.SUCCESS", partial.body.data.id).body).data.status).toBe("SUCCESS");
  });

  it("replays idempotent POSTs, including ones without a body, and rejects a reused key with another payload", async () => {
    const fake = new FakePivot();
    const s = (await create(fake, "k")).body.data;
    const first = await call(fake, "POST", `/v2/payments/${s.id}/capture`, undefined, { "x-request-id": "key-1" });
    const again = await call(fake, "POST", `/v2/payments/${s.id}/capture`, undefined, { "x-request-id": "key-1" });
    expect(again.body.data.id).toBe(first.body.data.id);
    const other = await call(fake, "POST", `/v2/payments/${s.id}/capture`, { amount: { value: 1, currency: "IDR" } }, { "x-request-id": "key-1" });
    expect(other.status).toBe(409);
  });

  it("applies a fault the configured number of times and sets Retry-After", async () => {
    const fake = new FakePivot();
    fake.inject({ method: "GET", path: /^\/v2\/payments/, fault: { kind: "status", status: 503, retryAfter: "2" }, times: 2 });
    const a = await call(fake, "GET", "/v2/payments");
    expect(a.status).toBe(503);
    expect(a.headers.get("retry-after")).toBe("2");
    expect(a.body.code).toBe("http_503");
    expect((await call(fake, "GET", "/v2/payments")).status).toBe(503);
    expect((await call(fake, "GET", "/v2/payments")).status).toBe(200);
  });

  it("hangs until aborted, and hangs without a signal forever", async () => {
    const fake = new FakePivot();
    fake.inject({ path: "/v2/payments", fault: { kind: "hang" }, times: 2 });
    const t = await token(fake);
    const controller = new AbortController();
    const pending = fake.fetch(`${fake.baseUrl}/v2/payments`, { headers: { authorization: `Bearer ${t}` }, signal: controller.signal });
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    const forever = fake.fetch(`${fake.baseUrl}/v2/payments`, { headers: { authorization: `Bearer ${t}` } });
    const result = await Promise.race([forever.then(() => "answered"), new Promise((r) => setTimeout(() => r("still waiting"), 20))]);
    expect(result).toBe("still waiting");
  });
});
