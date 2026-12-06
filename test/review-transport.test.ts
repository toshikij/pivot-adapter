/**
 * Regression tests from an independent review. Each reproduces a bug that was
 * found and fixed; they must keep passing.
 */
import { describe, expect, it, vi } from "vitest";
import { createTokenManager } from "../src/auth.js";
import { resolveConfig } from "../src/config.js";
import { PivotAbortError, PivotError } from "../src/errors.js";
import { Transport, type TransportRequest } from "../src/transport.js";
import { hang, json, ok, scriptedTransport } from "./helpers.js";

const POST: TransportRequest = { operation: "t.post", method: "POST", path: "/v2/payments", body: { a: 1 }, idempotencyKey: "abcdefghijklmnop1234", auth: "token" };

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("review: 5xx outside the hard-coded list", () => {
  it.each([501, 505, 507, 520, 522, 524, 599])("POST %s -> mayHaveSucceeded true", async (status) => {
    const { transport } = scriptedTransport([() => json(status, {})], { retry: { maxRetries: 0 } });
    const error = (await caught(transport.send(POST))) as PivotError;
    expect(error).toBeInstanceOf(PivotError);
    expect(error.mayHaveSucceeded).toBe(true);
  });
});

describe("review: async logger", () => {
  it("a logger that returns a rejected promise does not cause an unhandled rejection", async () => {
    const saved = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const logger = { log: async () => Promise.reject(new Error("log sink down")) };
      const { transport } = scriptedTransport([() => json(503, {}), () => ok({ id: "x" })], { logger });
      const res = await transport.send(POST);
      expect(res.data).toEqual({ id: "x" });
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      for (const l of saved) process.on("unhandledRejection", l);
    }
  });
});

describe("review: caller abort while the access token is being obtained", () => {
  it("does not send the request when the caller aborts during getToken", async () => {
    const controller = new AbortController();
    const { transport, tokens, fetch } = scriptedTransport([hang], { timeoutMs: 200, retry: { maxRetries: 0 } });
    tokens.getToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => controller.abort(new Error("user left")), 5);
          setTimeout(() => resolve("token-late"), 20);
        }),
    );
    const started = Date.now();
    const error = await caught(transport.send({ ...POST, signal: controller.signal }));
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(PivotAbortError);
    // Correct: the payment POST is never sent once the caller has aborted.
    expect(fetch).not.toHaveBeenCalled();
    // Correct: rejects promptly, not after the per-attempt timeout.
    expect(elapsed).toBeLessThan(150);
  });

  it("with the real TokenManager, an abort during a hanging token fetch is honoured promptly", async () => {
    // Same wiring as PivotClient: the token manager sends through the same Transport.
    const fetch = vi.fn(() => new Promise<Response>(() => undefined)); // token endpoint hangs
    const config = resolveConfig({
      environment: "sandbox",
      merchantId: "merchant-id",
      merchantSecret: "merchant-secret-value",
      fetch,
      timeoutMs: 60,
      sleep: async () => undefined,
      retry: { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const transport = new Transport(config);
    transport.setTokenProvider(createTokenManager(transport, config.now, config.tokenRefreshSkewMs));
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("user left")), 10);
    const started = Date.now();
    const error = await caught(transport.send({ ...POST, signal: controller.signal }));
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(PivotAbortError);
    expect(elapsed).toBeLessThan(50);
  });
});

describe("review: merchant secret hygiene", () => {
  it("rejects a merchantSecret that cannot be sent as a header (otherwise it leaks into error messages)", async () => {
    const secret = "super-secret\nvalue";
    let threw = false;
    try {
      resolveConfig({ environment: "sandbox", merchantId: "merchant-id", merchantSecret: secret, fetch: globalThis.fetch.bind(globalThis) });
    } catch {
      threw = true;
    }
    if (threw) return; // correct behaviour
    // Config accepted it: show the consequence through the real token flow.
    const config = resolveConfig({
      environment: "sandbox",
      merchantId: "merchant-id",
      merchantSecret: secret,
      baseUrl: "http://127.0.0.1:1",
      fetch: (input, init) => globalThis.fetch(input, init),
      sleep: async () => undefined,
      retry: { maxRetries: 0 },
    });
    const transport = new Transport(config);
    transport.setTokenProvider(createTokenManager(transport, config.now, config.tokenRefreshSkewMs));
    const error = (await caught(transport.send(POST))) as Error;
    const chain: string[] = [];
    for (let e: unknown = error; e instanceof Error; e = e.cause) chain.push(e.message);
    expect(chain.join(" | ")).not.toContain("super-secret");
  });
});

describe("review: hostile thrown values", () => {
  it("a rejection value whose `code` getter throws still yields a PivotError with mayHaveSucceeded", async () => {
    const weird = {
      get code(): string {
        throw new Error("getter exploded");
      },
    };
    const { transport } = scriptedTransport([() => Promise.reject(weird)], { retry: { maxRetries: 0 } });
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotError);
    expect((error as PivotError).mayHaveSucceeded).toBe(true);
  });
});

describe("review: environment / baseUrl guard", () => {
  it("a sandbox client cannot be pointed at the production host (trailing-dot FQDN)", () => {
    expect(() => resolveConfig({ environment: "sandbox", merchantId: "m", merchantSecret: "s", baseUrl: "https://api.pivot-payment.com." })).toThrow();
  });
  it("a production client cannot be pointed at the sandbox host (trailing-dot FQDN)", () => {
    expect(() => resolveConfig({ environment: "production", merchantId: "m", merchantSecret: "s", baseUrl: "https://api-stg.pivot-payment.com." })).toThrow();
  });
});

// Sanity checks of the contract (expected to PASS; they document what was attacked and held).
describe("review sanity (should pass)", () => {
  it("token failure on a retry keeps mayHaveSucceeded from the earlier 503", async () => {
    const { transport, tokens } = scriptedTransport([() => json(503, {})]);
    let n = 0;
    tokens.getToken.mockImplementation(async () => {
      if (++n === 2) throw new Error("token endpoint down");
      return "t1";
    });
    const error = (await caught(transport.send(POST))) as PivotError;
    expect(error.name).toBe("PivotAuthError");
    expect(error.mayHaveSucceeded).toBe(true);
  });

  it("same X-REQUEST-ID on every attempt, including the 401 refresh", async () => {
    const { transport, calls } = scriptedTransport([hang, () => json(401, {}), () => json(503, {}), () => ok({})], { timeoutMs: 10 });
    await transport.send(POST);
    expect(calls.map((c) => c.headers["x-request-id"])).toEqual(Array(4).fill("abcdefghijklmnop1234"));
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer token-1", "Bearer token-2", "Bearer token-3", "Bearer token-4"]);
  });

  it("401 after a timeout keeps mayHaveSucceeded true", async () => {
    const { transport } = scriptedTransport([hang, () => json(401, {}), () => json(401, {})], { timeoutMs: 10 });
    const error = (await caught(transport.send(POST))) as PivotError;
    expect(error.mayHaveSucceeded).toBe(true);
  });

  it("2xx with non-00 code on POST -> true; abort during body read -> true", async () => {
    const { transport } = scriptedTransport([() => json(200, { code: "99", message: "x" })], { retry: { maxRetries: 0 } });
    expect(((await caught(transport.send(POST))) as PivotError).mayHaveSucceeded).toBe(true);
    const controller = new AbortController();
    const { transport: t2 } = scriptedTransport([
      () => {
        setTimeout(() => controller.abort(), 5);
        return new Response(new ReadableStream({ start() {} }), { status: 200 });
      },
    ]);
    const e2 = (await caught(t2.send({ ...POST, signal: controller.signal }))) as PivotError;
    expect(e2).toBeInstanceOf(PivotAbortError);
    expect(e2.mayHaveSucceeded).toBe(true);
  });
});
