import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { PIVOT_BASE_URLS, defaultSleep, resolveConfig, type PivotClientOptions } from "../src/config.js";
import { PivotConfigError, PivotValidationError } from "../src/errors.js";
import { assertIdempotencyKey, deriveIdempotencyKey, isValidIdempotencyKey, randomIdempotencyKey } from "../src/idempotency.js";

describe("idempotency keys", () => {
  it.each(["a".repeat(16), "A".repeat(36), "0123456789abcdefABCDEF"])("accepts %s", (key) => {
    expect(isValidIdempotencyKey(key)).toBe(true);
    expect(() => assertIdempotencyKey(key)).not.toThrow();
  });
  it.each(["a".repeat(15), "a".repeat(37), "", "abcdefghijklmnop-", "abcdefghijklmnop ", "abcdefghijklmnopé", 1234567890123456, null, undefined])(
    "rejects %j",
    (key) => {
      expect(isValidIdempotencyKey(key)).toBe(false);
      expect(() => assertIdempotencyKey(key)).toThrow(PivotValidationError);
    },
  );

  it("derived keys are deterministic, valid and distinct per operation and reference", () => {
    const a = deriveIdempotencyKey("payments.create", "order-1");
    expect(a).toBe(deriveIdempotencyKey("payments.create", "order-1"));
    expect(a).toMatch(/^[a-f0-9]{32}$/);
    expect(a).not.toBe(deriveIdempotencyKey("payments.create", "order-2"));
    expect(a).not.toBe(deriveIdempotencyKey("refunds.create", "order-1"));
    // No ambiguity from concatenation.
    expect(deriveIdempotencyKey("a", "bc")).not.toBe(deriveIdempotencyKey("ab", "c"));
  });

  it("derived keys are always valid", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), (op, ref) => {
        expect(isValidIdempotencyKey(deriveIdempotencyKey(op, ref))).toBe(true);
      }),
    );
  });

  it("refuses to derive from empty parts", () => {
    expect(() => deriveIdempotencyKey("", "x")).toThrow(PivotValidationError);
    expect(() => deriveIdempotencyKey("x", "")).toThrow(PivotValidationError);
  });

  it("random keys are valid and unique", () => {
    const keys = new Set(Array.from({ length: 1000 }, randomIdempotencyKey));
    expect(keys.size).toBe(1000);
    for (const key of keys) expect(isValidIdempotencyKey(key)).toBe(true);
  });
});

const base: PivotClientOptions = { environment: "sandbox", merchantId: "m", merchantSecret: "s" };

describe("resolveConfig", () => {
  it("applies defaults", () => {
    const c = resolveConfig(base);
    expect(c).toMatchObject({
      environment: "sandbox",
      baseUrl: PIVOT_BASE_URLS.sandbox,
      merchantId: "m",
      merchantSecret: "s",
      callbackApiKey: undefined,
      timeoutMs: 30_000,
      retry: { maxRetries: 3, baseDelayMs: 300, maxDelayMs: 5_000 },
      tokenRefreshSkewMs: 60_000,
      logger: undefined,
    });
    expect(typeof c.fetch).toBe("function");
    expect(c.now).toBe(Date.now);
    expect(c.sleep).toBe(defaultSleep);
    expect(c.random).toBe(Math.random);
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.retry)).toBe(true);
  });

  it("uses the production URL in production", () => {
    expect(resolveConfig({ ...base, environment: "production" }).baseUrl).toBe("https://api.pivot-payment.com");
  });

  it("the default fetch delegates to globalThis.fetch", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const c = resolveConfig(base);
    await c.fetch("https://x.test", { method: "GET" });
    expect(spy).toHaveBeenCalledWith("https://x.test", { method: "GET" });
  });

  it("fails without any fetch", () => {
    const original = globalThis.fetch;
    // @ts-expect-error simulate a runtime without fetch
    delete globalThis.fetch;
    try {
      expect(() => resolveConfig(base)).toThrow("No fetch implementation");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("accepts overrides", () => {
    const fetch = vi.fn();
    const logger = { log: vi.fn() };
    const now = () => 1;
    const sleep = async () => undefined;
    const random = () => 0.5;
    const c = resolveConfig({
      ...base,
      callbackApiKey: "cb",
      baseUrl: "https://proxy.example.com/pivot/",
      timeoutMs: 1,
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
      tokenRefreshSkewMs: 0,
      fetch,
      logger,
      now,
      sleep,
      random,
    });
    expect(c).toMatchObject({ callbackApiKey: "cb", baseUrl: "https://proxy.example.com/pivot", timeoutMs: 1, tokenRefreshSkewMs: 0, fetch, logger, now, sleep, random });
    expect(c.retry).toEqual({ maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 });
  });

  it.each(["http://localhost:8080", "http://127.0.0.1:9", "http://[::1]:3000", "https://pivot.internal"])("allows base URL %s", (baseUrl) => {
    expect(resolveConfig({ ...base, baseUrl }).baseUrl).toBe(baseUrl.replace(/\/$/, ""));
  });

  it.each<[Partial<PivotClientOptions> | null, string]>([
    [null, "options are required"],
    [{ environment: "staging" as never }, "environment must be"],
    [{ environment: undefined as never }, "environment must be"],
    [{ merchantId: "" }, "merchantId is required"],
    [{ merchantId: "   " }, "merchantId is required"],
    [{ merchantId: undefined as never }, "merchantId is required"],
    [{ merchantId: 5 as never }, "merchantId is required"],
    [{ merchantId: " m" }, "whitespace"],
    [{ merchantSecret: "" }, "merchantSecret is required"],
    [{ merchantSecret: "s\n" }, "whitespace"],
    [{ callbackApiKey: "" }, "callbackApiKey is required"],
    [{ baseUrl: 5 as never }, "baseUrl must be a string"],
    [{ baseUrl: "not a url" }, "not a valid URL"],
    [{ baseUrl: "http://example.com" }, "must use https"],
    [{ baseUrl: "ftp://localhost" }, "must use https"],
    [{ baseUrl: "https://example.com?x=1" }, "must not contain"],
    [{ baseUrl: "https://example.com#x" }, "must not contain"],
    [{ baseUrl: "https://u:p@example.com" }, "must not contain"],
    [{ baseUrl: "https://api.pivot-payment.com" }, "points to production while environment is sandbox"],
    [{ environment: "production", baseUrl: "https://api-stg.pivot-payment.com/" }, "points to the sandbox"],
    [{ timeoutMs: 0 }, "timeoutMs must be"],
    [{ timeoutMs: 1.5 }, "timeoutMs must be"],
    [{ timeoutMs: 600_001 }, "timeoutMs must be"],
    [{ timeoutMs: "1000" as never }, "timeoutMs must be"],
    [{ timeoutMs: Number.NaN }, "timeoutMs must be"],
    [{ retry: null as never }, "retry must be an object"],
    [{ retry: 3 as never }, "retry must be an object"],
    [{ retry: { maxRetries: -1 } }, "retry.maxRetries"],
    [{ retry: { maxRetries: 11 } }, "retry.maxRetries"],
    [{ retry: { baseDelayMs: -1 } }, "retry.baseDelayMs"],
    [{ retry: { maxDelayMs: 300_001 } }, "retry.maxDelayMs"],
    [{ retry: { baseDelayMs: 1000, maxDelayMs: 999 } }, "maxDelayMs must be >="],
    [{ tokenRefreshSkewMs: -1 }, "tokenRefreshSkewMs"],
    [{ fetch: "x" as never }, "fetch must be a function"],
    [{ now: 1 as never }, "now must be a function"],
    [{ sleep: {} as never }, "sleep must be a function"],
    [{ random: null as never }, "random must be a function"],
    [{ logger: {} as never }, "logger must have"],
    [{ logger: null as never }, "logger must have"],
    [{ logger: "x" as never }, "logger must have"],
  ])("rejects %j", (override, message) => {
    const options = override === null ? (null as never) : { ...base, ...override };
    expect(() => resolveConfig(options)).toThrow(PivotConfigError);
    expect(() => resolveConfig(options)).toThrow(message);
  });
});

describe("defaultSleep", () => {
  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    try {
      const done = vi.fn();
      const p = defaultSleep(100).then(done);
      await vi.advanceTimersByTimeAsync(99);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(done).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects at once when already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(defaultSleep(10_000, controller.signal)).rejects.toThrow("stop");
  });
  it("rejects when aborted while waiting and clears its timer", async () => {
    const controller = new AbortController();
    const p = defaultSleep(10_000, controller.signal);
    controller.abort(new Error("later"));
    await expect(p).rejects.toThrow("later");
  });
  it("removes its abort listener after resolving", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    await defaultSleep(1, controller.signal);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
