import { describe, expect, it, vi } from "vitest";
import { TokenManager, createTokenManager, parseAccessToken } from "../src/auth.js";
import { PivotResponseError } from "../src/errors.js";
import {
  parseCapture,
  parseChargeList,
  parsePagination,
  parsePaymentSession,
  parsePaymentSessionList,
  parseRefund,
  parseRefundList,
  parseSimulation,
} from "../src/schemas.js";
import { chargeData, json, ok, refundData, scriptedTransport, sessionData } from "./helpers.js";

describe("parseAccessToken", () => {
  it.each([
    [{ accessToken: "abc", expiresIn: "900", tokenType: "Bearer" }, 900],
    [{ accessToken: "abc", expiresIn: 900 }, 900],
    [{ accessToken: "abc", expiresIn: " 60 ", tokenType: "bearer" }, 60],
    [{ accessToken: "abc", expiresIn: "1", tokenType: null }, 1],
  ])("accepts %j", (data, seconds) => {
    expect(parseAccessToken(data)).toEqual({ accessToken: "abc", expiresInSeconds: seconds });
  });

  it.each([
    [undefined, "no data"],
    [null, "no data"],
    ["token", "no data"],
    [{ expiresIn: "900" }, "no usable accessToken"],
    [{ accessToken: "", expiresIn: "900" }, "no usable accessToken"],
    [{ accessToken: "   ", expiresIn: "900" }, "no usable accessToken"],
    [{ accessToken: "a b", expiresIn: "900" }, "no usable accessToken"],
    [{ accessToken: 5, expiresIn: "900" }, "no usable accessToken"],
    [{ accessToken: "a", expiresIn: "900", tokenType: "MAC" }, "unsupported token type"],
    [{ accessToken: "a", expiresIn: "900", tokenType: 1 }, "unsupported token type"],
    [{ accessToken: "a" }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: "0" }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: 0 }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: -5 }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: 1.5 }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: "15m" }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: "-900" }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: Number.POSITIVE_INFINITY }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: "99999999999999999999" }, "invalid expiresIn"],
    [{ accessToken: "a", expiresIn: null }, "invalid expiresIn"],
  ])("rejects %j", (data, message) => {
    expect(() => parseAccessToken(data)).toThrow(PivotResponseError);
    expect(() => parseAccessToken(data)).toThrow(message);
  });
});

describe("TokenManager", () => {
  function manager(skew = 60_000, ttl = 900) {
    let now = 0;
    let n = 0;
    const fetchToken = vi.fn(async () => ({ accessToken: `t${++n}`, expiresInSeconds: ttl }));
    const tm = new TokenManager(fetchToken, () => now, skew);
    return { tm, fetchToken, advance: (ms: number) => (now += ms) };
  }

  it("caches the token until refreshAt = expiry - skew", async () => {
    const { tm, fetchToken, advance } = manager();
    expect(await tm.getToken()).toBe("t1");
    advance(839_999);
    expect(await tm.getToken()).toBe("t1");
    advance(1);
    expect(await tm.getToken()).toBe("t2");
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it("limits the skew to half the lifetime for short-lived tokens", async () => {
    const { tm, fetchToken, advance } = manager(60_000, 10);
    await tm.getToken();
    advance(4_999);
    await tm.getToken();
    expect(fetchToken).toHaveBeenCalledTimes(1);
    advance(1);
    await tm.getToken();
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it("shares one refresh between concurrent callers", async () => {
    const { tm, fetchToken } = manager();
    const tokens = await Promise.all(Array.from({ length: 50 }, () => tm.getToken()));
    expect(new Set(tokens)).toEqual(new Set(["t1"]));
    expect(fetchToken).toHaveBeenCalledTimes(1);
  });

  it("a failed refresh is not cached; the next call tries again", async () => {
    const { tm, fetchToken } = manager();
    fetchToken.mockRejectedValueOnce(new Error("down"));
    const [a, b] = await Promise.allSettled([tm.getToken(), tm.getToken()]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(await tm.getToken()).toBe("t1");
  });

  it("invalidate drops only the matching token", async () => {
    const { tm, fetchToken } = manager();
    await tm.getToken();
    tm.invalidate("other");
    expect(await tm.getToken()).toBe("t1");
    tm.invalidate("t1");
    expect(await tm.getToken()).toBe("t2");
    expect(fetchToken).toHaveBeenCalledTimes(2);
    tm.invalidate("t1");
    expect(await tm.getToken()).toBe("t2");
  });

  it("measures the lifetime from before the request", async () => {
    let now = 0;
    const tm = new TokenManager(
      async () => {
        now += 30_000; // slow token endpoint
        return { accessToken: "x", expiresInSeconds: 100 };
      },
      () => now,
      0,
    );
    await tm.getToken();
    expect(now).toBe(30_000);
    now = 99_999;
    expect(await tm.getToken()).toBe("x");
  });

  it("createTokenManager requests /v1/access-token with merchant credentials", async () => {
    const { transport, calls } = scriptedTransport([() => ok({ accessToken: "tok", expiresIn: "900", tokenType: "Bearer" })]);
    const tm = createTokenManager(transport, () => 0, 60_000);
    expect(await tm.getToken()).toBe("tok");
    expect(calls[0]!.url).toBe("https://api-stg.pivot-payment.com/v1/access-token");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ grantType: "client_credentials" });
    expect(calls[0]!.headers["x-merchant-id"]).toBe("merchant-id");
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it("createTokenManager surfaces a bad token response", async () => {
    const { transport } = scriptedTransport([() => ok({ accessToken: "" })]);
    await expect(createTokenManager(transport, () => 0, 0).getToken()).rejects.toThrow("no usable accessToken");
    const { transport: t2 } = scriptedTransport([() => json(401, { code: "credentials_invalid", message: "bad" })]);
    await expect(createTokenManager(t2, () => 0, 0).getToken()).rejects.toThrow("credentials_invalid");
  });
});

describe("parsePaymentSession", () => {
  it("normalises amounts and null chargeDetails, keeps unknown fields", () => {
    const s = parsePaymentSession(
      sessionData({ amount: { value: "49000.00", currency: "IDR" }, extra: { nested: true }, chargeDetails: null, paymentUrl: "https://pay" }),
    );
    expect(s.amount).toEqual({ value: 49000, currency: "IDR" });
    expect(s.chargeDetails).toEqual([]);
    expect(s.extra).toEqual({ nested: true });
    expect(s.paymentUrl).toBe("https://pay");
  });

  it("accepts missing optional fields and the full documented example", () => {
    expect(parsePaymentSession({ id: "a", clientReferenceId: "b", amount: { value: 1, currency: "IDR" }, status: "PAID" }).chargeDetails).toEqual([]);
    const s = parsePaymentSession(
      sessionData({
        status: "PAID",
        mode: "REDIRECT",
        paymentType: "SINGLE",
        autoConfirm: true,
        paymentMethod: { type: "QR" },
        expiryAt: "2025-12-30T23:59:00Z",
        cancelledAt: null,
        cancellationReason: null,
        investigationStatus: null,
        customerId: "c",
        metadata: { invoiceNo: "INV001" },
        chargeDetails: [chargeData({ qr: { qrContent: "000201" }, authorizedAmount: null, isCaptured: true, paidAt: "2025-06-24T09:56:39Z", failureCode: null })],
      }),
    );
    expect(s.chargeDetails[0]!.qr).toEqual({ qrContent: "000201" });
    expect(s.chargeDetails[0]!.capturedAmount).toEqual({ value: 49000, currency: "IDR" });
  });

  it.each([
    ["missing id", { id: undefined }],
    ["empty id", { id: "" }],
    ["numeric id", { id: 5 }],
    ["missing reference", { clientReferenceId: undefined }],
    ["missing amount", { amount: undefined }],
    ["bad currency", { amount: { value: 1, currency: "rp" } }],
    ["fractional IDR", { amount: { value: "100.50", currency: "IDR" } }],
    ["negative amount", { amount: { value: -1, currency: "IDR" } }],
    ["amount not an object", { amount: 49000 }],
    ["missing status", { status: undefined }],
    ["empty status", { status: "" }],
    ["bad chargeDetails", { chargeDetails: {} }],
    ["bad charge", { chargeDetails: [{ id: "c" }] }],
    ["bad charge amount", { chargeDetails: [chargeData({ capturedAmount: { value: "x", currency: "IDR" } })] }],
    ["bad metadata", { metadata: "x" }],
    ["paymentUrl not a string", { paymentUrl: 5 }],
  ])("rejects %s", (_, override) => {
    expect(() => parsePaymentSession(sessionData(override))).toThrow(PivotResponseError);
  });

  it.each([null, undefined, "x", [], 5])("rejects non-object %j", (data) => {
    expect(() => parsePaymentSession(data)).toThrow("Unexpected payment session from Pivot");
  });

  it("carries mayHaveSucceeded and describes the first issues", () => {
    try {
      parsePaymentSession({}, true);
      expect.unreachable();
    } catch (error) {
      expect((error as PivotResponseError).mayHaveSucceeded).toBe(true);
      expect((error as PivotResponseError).message).toContain("id:");
    }
    try {
      parsePaymentSession(null);
      expect.unreachable();
    } catch (error) {
      expect((error as PivotResponseError).message).toContain("(root)");
      expect((error as PivotResponseError).mayHaveSucceeded).toBe(false);
    }
  });
});

describe("list, refund, capture, pagination, simulation parsers", () => {
  it("parse lists, treating null/undefined data as empty", () => {
    expect(parsePaymentSessionList([sessionData()])).toHaveLength(1);
    expect(parsePaymentSessionList(null)).toEqual([]);
    expect(parsePaymentSessionList(undefined)).toEqual([]);
    expect(parseChargeList([chargeData()])).toHaveLength(1);
    expect(parseChargeList(undefined)).toEqual([]);
    expect(parseRefundList([refundData()])).toHaveLength(1);
    expect(parseRefundList(null)).toEqual([]);
    expect(() => parsePaymentSessionList({})).toThrow("payment session list");
    expect(() => parseChargeList([{}])).toThrow("charge list");
    expect(() => parseRefundList("x")).toThrow("refund list");
  });

  it("parses refunds with string amounts", () => {
    const r = parseRefund(refundData({ amount: { value: "500.00", currency: "IDR" } }));
    expect(r.amount).toEqual({ value: 500, currency: "IDR" });
    expect(r.capturedAmount).toEqual({ value: 49000, currency: "IDR" });
    expect(parseRefund(refundData({ amount: null, capturedAmount: undefined })).amount).toBeNull();
    expect(() => parseRefund(refundData({ status: 1 }))).toThrow(PivotResponseError);
    expect(() => parseRefund(refundData({ clientReferenceId: "" }), true)).toThrow(expect.objectContaining({ mayHaveSucceeded: true }));
  });

  it("parses captures", () => {
    expect(parseCapture({ id: "c", status: "PENDING", amount: { value: 12000, currency: "IDR" } }).amount).toEqual({ value: 12000, currency: "IDR" });
    expect(() => parseCapture({ status: "PENDING" })).toThrow("Unexpected capture");
  });

  it("parses pagination or derives it", () => {
    expect(parsePagination({ page: 2, perPage: 20, totalItems: 400, totalPages: 20 }, 20)).toEqual({ page: 2, perPage: 20, totalItems: 400, totalPages: 20 });
    expect(parsePagination(undefined, 3)).toEqual({ page: 1, perPage: 3, totalItems: 3, totalPages: 1 });
    expect(parsePagination(null, 0)).toEqual({ page: 1, perPage: 0, totalItems: 0, totalPages: 0 });
    expect(() => parsePagination({ page: -1, perPage: 1, totalItems: 1, totalPages: 1 }, 1)).toThrow("pagination");
    expect(() => parsePagination({ page: 1.5, perPage: 1, totalItems: 1, totalPages: 1 }, 1)).toThrow("pagination");
  });

  it.each([
    [{ updated: true }, true],
    [{ updated: "true" }, true],
    [{ updated: false }, false],
    [{ updated: "false" }, false],
  ])("parses simulation %j", (data, expected) => {
    expect(parseSimulation(data)).toBe(expected);
  });

  it("rejects a bad simulation response", () => {
    expect(() => parseSimulation({ updated: "yes" })).toThrow("simulation result");
  });
});
