/**
 * End-to-end: an app wired exactly as the README says (rows first, compare-and-set
 * apply, webhook, reconciliation job) stays in sync with Pivot and fulfils each
 * paid order exactly once, whatever happens to the webhooks.
 */
import { describe, expect, it } from "vitest";
import { PivotClient } from "pivot-adapter";
import { FakePivot } from "pivot-adapter/testing";
import { ShopApp } from "./app.js";

function shop(fake = new FakePivot()) {
  const pivot = new PivotClient({ ...fake.clientOptions(), retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 } });
  return { fake, app: new ShopApp(pivot) };
}

const sessionOf = (app: ShopApp, orderId: string) => app.row(orderId).pivotSessionId!;

describe("checkout → webhook → fulfilment", () => {
  it("a paid order is fulfilled once, however many times the webhook arrives", async () => {
    const { fake, app } = shop();
    const { orderId, paymentUrl } = await app.checkout(49000);
    expect(paymentUrl).toEqual(expect.any(String));
    fake.pay(sessionOf(app, orderId));
    const callback = fake.callback("PAYMENT.PAID", sessionOf(app, orderId));
    expect(await app.webhook(callback)).toBe(200);
    expect(await app.webhook(callback)).toBe(200);
    expect(await app.webhook(fake.callback("CHARGE.SUCCESS", sessionOf(app, orderId)))).toBe(200);
    expect(app.row(orderId).paymentStatus).toBe("paid");
    expect(app.fulfilled.get(orderId)).toBe(1);
    expect(app.alerts).toEqual([]);
  });

  it("a stale pending callback after the paid one never moves the order back", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    const stale = fake.callback("PAYMENT.PROCESSING", sessionOf(app, orderId)); // body captured while pending
    fake.pay(sessionOf(app, orderId));
    await app.webhook(fake.callback("PAYMENT.PAID", sessionOf(app, orderId)));
    await app.webhook(stale);
    expect(app.row(orderId).paymentStatus).toBe("paid");
  });

  it("a forged or unsigned webhook changes nothing and is answered 401", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    const real = fake.callback("PAYMENT.PAID", sessionOf(app, orderId));
    expect(await app.webhook({ headers: { ...real.headers, "x-api-key": "guess" }, body: real.body })).toBe(401);
    expect(app.row(orderId).paymentStatus).toBe("pending");
  });

  it("an expired session closes the order without fulfilment", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    fake.expire(sessionOf(app, orderId));
    await app.webhook(fake.callback("PAYMENT.EXPIRED", sessionOf(app, orderId)));
    expect(app.row(orderId).paymentStatus).toBe("expired");
    expect(app.fulfilled.has(orderId)).toBe(false);
  });

  it("a lost create response still leaves one session, found and saved", async () => {
    const { fake, app } = shop();
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" }, times: 3 });
    const { orderId } = await app.checkout(49000);
    expect(fake.sessions.size).toBe(1);
    expect(fake.sessions.has(sessionOf(app, orderId))).toBe(true);
  });
});

describe("reconciliation: the safety net", () => {
  it("with every webhook lost, one job run records every outcome and fulfils each paid order once", async () => {
    const { fake, app } = shop();
    const paid = await app.checkout(49000);
    const expired = await app.checkout(10000);
    const failed = await app.checkout(20000);
    const pending = await app.checkout(30000);
    fake.pay(sessionOf(app, paid.orderId));
    fake.expire(sessionOf(app, expired.orderId));
    fake.fail(sessionOf(app, failed.orderId));

    const { paymentReport } = await app.reconcile();
    expect(paymentReport).toMatchObject({ checked: 4, changed: 3, unchanged: 1, failed: [], stopped: "completed" });
    expect(app.row(paid.orderId).paymentStatus).toBe("paid");
    expect(app.row(expired.orderId).paymentStatus).toBe("expired");
    expect(app.row(failed.orderId).paymentStatus).toBe("failed");
    expect(app.row(pending.orderId).paymentStatus).toBe("pending");
    expect(app.fulfilled.get(paid.orderId)).toBe(1);

    const second = await app.reconcile();
    expect(second.paymentReport).toMatchObject({ checked: 4, changed: 0, unchanged: 4 });
    expect(app.fulfilled.get(paid.orderId)).toBe(1);
  });

  it("finds a late payment on an order already closed, fulfils it and alerts", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    app.row(orderId).paymentStatus = "expired"; // e.g. closed by our own timer
    fake.pay(sessionOf(app, orderId));
    await app.reconcile();
    expect(app.row(orderId).paymentStatus).toBe("paid");
    expect(app.fulfilled.get(orderId)).toBe(1);
    expect(app.alerts).toEqual([{ ref: orderId, reason: "late_payment" }]);
  });

  it("an underpaid order is never fulfilled and is flagged", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    fake.pay(sessionOf(app, orderId), 1000);
    await app.reconcile();
    expect(app.fulfilled.has(orderId)).toBe(false);
    expect(app.alerts).toEqual([{ ref: orderId, reason: "underpaid" }]);
  });

  it("an order whose session was never created is closed by onNotFound", async () => {
    const { fake, app } = shop();
    fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-before" }, times: 10 });
    await expect(app.checkout(49000)).rejects.toThrow();
    const [row] = [...app.orders.values()];
    const { paymentReport } = await app.reconcile();
    expect(paymentReport.notFound).toBe(1);
    expect(row!.paymentStatus).toBe("expired");
  });

  it("the webhook and two job runs racing each other fulfil once", async () => {
    const { fake, app } = shop();
    const orders = await Promise.all(Array.from({ length: 5 }, () => app.checkout(49000)));
    for (const o of orders) fake.pay(sessionOf(app, o.orderId));
    await Promise.all([
      app.reconcile(),
      app.reconcile(),
      ...orders.map((o) => app.webhook(fake.callback("PAYMENT.PAID", sessionOf(app, o.orderId)))),
    ]);
    for (const o of orders) {
      expect(app.row(o.orderId).paymentStatus).toBe("paid");
      expect(app.fulfilled.get(o.orderId)).toBe(1);
    }
  });

  it("a Pivot outage fails records without stopping the run; the next run converges", async () => {
    const { fake, app } = shop();
    const orders = await Promise.all(Array.from({ length: 3 }, () => app.checkout(49000)));
    for (const o of orders) fake.pay(sessionOf(app, o.orderId));
    // 3 attempts per record (maxRetries 2) x 3 records: every lookup of this run fails.
    fake.inject({ method: "GET", path: /^\/v2\/payments\//, fault: { kind: "status", status: 503 }, times: 9 });
    const first = await app.reconcile();
    expect(first.paymentReport.failed.map((f) => f.stage)).toEqual(["sync", "sync", "sync"]);
    for (const o of orders) expect(app.row(o.orderId).paymentStatus).toBe("pending");
    expect(first.paymentReport.stopped).toBe("completed");
    await app.reconcile();
    for (const o of orders) expect(app.fulfilled.get(o.orderId)).toBe(1);
  });
});

describe("refunds end to end", () => {
  it("refund → webhook success → stored; failed refunds are found by the job", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    fake.pay(sessionOf(app, orderId));
    await app.reconcile();

    const full = await app.refund(orderId);
    const partial = await app.refund(orderId, 1000);
    fake.setRefundStatus(full.pivotRefundId!, "SUCCESS");
    expect(await app.webhook(fake.callback("REFUND.SUCCESS", full.pivotRefundId!))).toBe(200);
    expect(app.refunds.get(full.id)!.status).toBe("succeeded");

    fake.setRefundStatus(partial.pivotRefundId!, "FAILED"); // its webhook is lost
    const { refundReport } = await app.reconcile();
    expect(refundReport).toMatchObject({ changed: 1, failed: [] });
    expect(app.refunds.get(partial.id)!.status).toBe("failed");
  });

  it("a refund recorded as failed that Pivot later reports as succeeded is applied and flagged", async () => {
    const { fake, app } = shop();
    const { orderId } = await app.checkout(49000);
    fake.pay(sessionOf(app, orderId));
    const row = await app.refund(orderId);
    row.status = "failed";
    fake.setRefundStatus(row.pivotRefundId!, "SUCCESS");
    await app.reconcile();
    expect(row.status).toBe("succeeded");
    expect(app.alerts.some((a) => a.ref === row.id)).toBe(true);
  });
});
