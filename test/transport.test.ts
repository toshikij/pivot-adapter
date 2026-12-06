import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";
import {
  PivotAbortError,
  PivotApiError,
  PivotAuthError,
  PivotError,
  PivotNetworkError,
  PivotResponseError,
  PivotTimeoutError,
} from "../src/errors.js";
import { Transport, certainlyRejected, parseRetryAfter, type TransportRequest } from "../src/transport.js";
import { drop, hang, json, ok, recordingLogger, scriptedTransport } from "./helpers.js";

const GET: TransportRequest = { operation: "t.get", method: "GET", path: "/v2/payments", auth: "token" };
const POST: TransportRequest = { operation: "t.post", method: "POST", path: "/v2/payments", body: { a: 1 }, idempotencyKey: "abcdefghijklmnop1234", auth: "token" };

async function caught(promise: Promise<unknown>): Promise<PivotError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PivotError);
    return error as PivotError;
  }
  throw new Error("expected a rejection");
}

describe("request building", () => {
  it("sends a GET with bearer auth and no body headers", async () => {
    const { transport, calls } = scriptedTransport([() => ok({ x: 1 }, { pagination: { page: 1 } })]);
    const res = await transport.send({ ...GET, query: { clientReferenceId: "a b&c", page: 2, skip: undefined } });
    expect(res).toEqual({ status: 200, data: { x: 1 }, pagination: { page: 1 }, attempts: 1 });
    const call = calls[0]!;
    expect(call.url).toBe("https://api-stg.pivot-payment.com/v2/payments?clientReferenceId=a+b%26c&page=2");
    expect(call.init.method).toBe("GET");
    expect(call.init.body).toBeUndefined();
    expect(call.init.redirect).toBe("error");
    expect(call.headers).toEqual({ accept: "application/json", authorization: "Bearer token-1" });
  });

  it("sends a POST with JSON body and the idempotency key", async () => {
    const { transport, calls } = scriptedTransport([() => ok({})]);
    await transport.send(POST);
    expect(calls[0]!.init.body).toBe('{"a":1}');
    expect(calls[0]!.headers).toMatchObject({ "content-type": "application/json", "x-request-id": "abcdefghijklmnop1234" });
  });

  it("uses merchant credentials for merchant auth", async () => {
    const { transport, calls, tokens } = scriptedTransport([() => ok({})]);
    await transport.send({ ...POST, auth: "merchant", idempotencyKey: undefined });
    expect(calls[0]!.headers).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "x-merchant-id": "merchant-id",
      "x-merchant-secret": "merchant-secret-value",
    });
    expect(tokens.getToken).not.toHaveBeenCalled();
  });

  it("joins the path onto a base URL with a path prefix", () => {
    const transport = new Transport(resolveConfig({ environment: "sandbox", merchantId: "m", merchantSecret: "s", baseUrl: "https://proxy.test/pivot" }));
    expect(transport.buildUrl("/v2/payments/a%2Fb")).toBe("https://proxy.test/pivot/v2/payments/a%2Fb");
    expect(() => transport.buildUrl("v2/payments")).toThrow('path must start with "/"');
  });

  it("fails without a token provider", async () => {
    const transport = new Transport(resolveConfig({ environment: "sandbox", merchantId: "m", merchantSecret: "s", fetch: vi.fn() }));
    const error = await caught(transport.send(GET));
    expect(error).toBeInstanceOf(PivotAuthError);
    expect(error.mayHaveSucceeded).toBe(false);
  });

  it("wraps token failures in PivotAuthError without sending", async () => {
    const { transport, tokens, fetch } = scriptedTransport([]);
    tokens.getToken.mockRejectedValueOnce(new Error("token down"));
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotAuthError);
    expect(error.mayHaveSucceeded).toBe(false);
    expect((error.cause as Error).message).toBe("token down");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("retries", () => {
  it.each([408, 429, 500, 502, 503, 504])("retries HTTP %i with the same idempotency key", async (status) => {
    const { transport, calls, sleeps } = scriptedTransport([() => json(status, { code: "x", message: "m" }), () => ok({ done: true })]);
    const res = await transport.send(POST);
    expect(res.attempts).toBe(2);
    expect(res.data).toEqual({ done: true });
    expect(calls.map((c) => c.headers["x-request-id"])).toEqual(["abcdefghijklmnop1234", "abcdefghijklmnop1234"]);
    expect(calls.map((c) => c.init.body)).toEqual(['{"a":1}', '{"a":1}']);
    expect(sleeps).toEqual([75]);
  });

  it.each([400, 403, 404, 409, 422, 418])("does not retry HTTP %i", async (status) => {
    const { transport, calls } = scriptedTransport([() => json(status, { code: "c", message: "m" })]);
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotApiError);
    expect((error as PivotApiError).status).toBe(status);
    expect((error as PivotApiError).retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("retries network errors and gives up after maxRetries with the last error", async () => {
    const { transport, calls, sleeps } = scriptedTransport([drop(), drop(), drop(), () => json(503, { code: "service_unavailable", message: "down" })]);
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotApiError);
    expect((error as PivotApiError).code).toBe("service_unavailable");
    expect(error.mayHaveSucceeded).toBe(true);
    expect(calls).toHaveLength(4);
    // Equal jitter with random 0.5: cap/2 + cap/4, cap = min(1000, 100 * 2^(n-1)).
    expect(sleeps).toEqual([75, 150, 300]);
  });

  it("caps backoff at maxDelayMs", async () => {
    const { transport, sleeps } = scriptedTransport([drop(), drop(), drop(), drop(), drop(), drop()], { retry: { maxRetries: 5, baseDelayMs: 300, maxDelayMs: 1000 } });
    await caught(transport.send(GET));
    expect(sleeps).toEqual([225, 450, 750, 750, 750]);
  });

  it("does not retry when maxRetries is 0", async () => {
    const { transport, calls } = scriptedTransport([drop()], { retry: { maxRetries: 0 } });
    const error = await caught(transport.send(GET));
    expect(error).toBeInstanceOf(PivotNetworkError);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [() => 0, 50],
    [() => 0.999999, 99],
    [() => 2, 100],
    [() => -1, 50],
  ])("clamps jitter randomness (%#)", async (random, expected) => {
    const { transport, sleeps } = scriptedTransport([drop(), () => ok({})], { random });
    await transport.send(GET);
    expect(sleeps).toEqual([expected]);
  });

  it("honours Retry-After seconds, capped at maxDelayMs", async () => {
    const { transport, sleeps } = scriptedTransport([
      () => json(429, { code: "frequency_above_limit", message: "slow" }, { "retry-after": "0" }),
      () => json(503, { code: "x", message: "y" }, { "retry-after": "999" }),
      () => ok({}),
    ]);
    await transport.send(GET);
    expect(sleeps).toEqual([0, 1000]);
  });

  it("honours Retry-After as an HTTP date and ignores garbage", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const { transport, sleeps } = scriptedTransport(
      [() => json(503, {}, { "retry-after": "Thu, 01 Jan 2026 00:00:00 GMT" }), () => json(503, {}, { "retry-after": "soon" }), () => ok({})],
      { now: () => now },
    );
    await transport.send(GET);
    expect(sleeps).toEqual([0, 150]);
  });

  it("a 401 refreshes the token once without using a retry", async () => {
    const { transport, calls, tokens, sleeps } = scriptedTransport([() => json(401, { code: "credentials_invalid", message: "expired" }), () => ok({ fine: 1 })], {
      retry: { maxRetries: 0 },
    });
    const res = await transport.send(GET);
    expect(res.data).toEqual({ fine: 1 });
    expect(tokens.invalidate).toHaveBeenCalledWith("token-1");
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(sleeps).toEqual([]);
  });

  it("a second 401 is thrown", async () => {
    const { transport, tokens } = scriptedTransport([() => json(401, { code: "credentials_invalid", message: "no" }), () => json(401, { code: "credentials_invalid", message: "no" })]);
    const error = await caught(transport.send(POST));
    expect((error as PivotApiError).status).toBe(401);
    expect(error.mayHaveSucceeded).toBe(false);
    expect(tokens.invalidate).toHaveBeenCalledTimes(1);
  });

  it("a 401 on merchant auth is not retried", async () => {
    const { transport, calls } = scriptedTransport([() => json(401, { code: "credentials_invalid", message: "bad" })]);
    const error = await caught(transport.send({ ...POST, auth: "merchant" }));
    expect((error as PivotApiError).status).toBe(401);
    expect(calls).toHaveLength(1);
  });
});

describe("response interpretation", () => {
  it("parses a full Pivot error", async () => {
    const { transport } = scriptedTransport([
      () =>
        json(
          400,
          {
            code: "api_validation_error",
            message: "invalid",
            error: { type: "API_ERROR", source: "UPSTREAM", details: [{ field: "email", message: "Email is required" }, { bogus: 1 }, "x"], trace_id: "t1" },
          },
          { "x-request-id": "rid" },
        ),
    ]);
    const error = (await caught(transport.send(POST))) as PivotApiError;
    expect(error).toMatchObject({
      status: 400,
      code: "api_validation_error",
      type: "API_ERROR",
      source: "UPSTREAM",
      traceId: "t1",
      requestId: "rid",
      retryable: false,
      mayHaveSucceeded: false,
      details: [
        { field: "email", message: "Email is required" },
        { field: "", message: "" },
      ],
    });
    expect(error.message).toBe("Pivot API error 400 api_validation_error: invalid");
  });

  it("reads traceId (camelCase) and falls back to the x-trace-id header", async () => {
    const { transport } = scriptedTransport([
      () => json(422, { code: "c", message: "m", error: { traceId: "camel" } }),
      () => json(422, { code: "c", message: "m", error: { details: "not-an-array" } }, { "x-trace-id": "hdr" }),
    ]);
    expect(((await caught(transport.send(GET))) as PivotApiError).traceId).toBe("camel");
    const second = (await caught(transport.send(GET))) as PivotApiError;
    expect(second.traceId).toBe("hdr");
    expect(second.details).toEqual([]);
  });

  it("builds an error from a non-JSON error body", async () => {
    const { transport } = scriptedTransport([() => new Response("<html>Bad gateway</html>", { status: 403, statusText: "Forbidden" })]);
    const error = (await caught(transport.send(GET))) as PivotApiError;
    expect(error).toMatchObject({ status: 403, code: "http_403", retryable: false });
    expect(error.message).toContain("Forbidden");
  });

  it("uses a generic message when there is no statusText", async () => {
    const { transport } = scriptedTransport([() => new Response("", { status: 404 })]);
    const error = (await caught(transport.send(GET))) as PivotApiError;
    expect(error.message).toBe("Pivot API error 404 http_404: Request failed");
  });

  it("treats an error envelope that is a JSON array like no envelope", async () => {
    const { transport } = scriptedTransport([() => json(400, [1, 2])]);
    expect(((await caught(transport.send(GET))) as PivotApiError).code).toBe("http_400");
  });

  it("2xx with a non-JSON body is retried, then fails as PivotResponseError", async () => {
    const { transport, calls } = scriptedTransport([() => new Response("{trunc"), () => new Response("")], { retry: { maxRetries: 1 } });
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotResponseError);
    expect((error as PivotResponseError).retryable).toBe(true);
    expect(error.mayHaveSucceeded).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("2xx with a non-JSON body then a good one succeeds", async () => {
    const { transport } = scriptedTransport([() => new Response("   "), () => ok({ ok: 1 })]);
    expect((await transport.send(GET)).data).toEqual({ ok: 1 });
  });

  it.each([
    ["no code", { message: "x", data: {} }],
    ["numeric code", { code: 0, data: {} }],
    ["array", [{ code: "00" }]],
    ["null", null],
    ["string", "ok"],
  ])("2xx JSON without a response code (%s) is not retried", async (_, body) => {
    const { transport, calls } = scriptedTransport([() => json(200, JSON.stringify(body))]);
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotResponseError);
    expect((error as PivotResponseError).retryable).toBe(false);
    expect(error.mayHaveSucceeded).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("2xx with a non-00 code is an API error that may have succeeded on POST", async () => {
    const { transport } = scriptedTransport([() => json(200, { code: "99", message: "odd" }), () => json(200, { code: "99" })]);
    const post = (await caught(transport.send(POST))) as PivotApiError;
    expect(post).toMatchObject({ status: 200, code: "99", retryable: false, mayHaveSucceeded: true });
    const get = (await caught(transport.send(GET))) as PivotApiError;
    expect(get.mayHaveSucceeded).toBe(false);
    expect(get.message).toBe("Pivot API error 200 99: Request failed");
  });

  it.each([200, 201, 204])("accepts any 2xx (%i) with code 00", async (status) => {
    const { transport } = scriptedTransport([() => new Response(JSON.stringify({ code: "00" }), { status: status === 204 ? 200 : status })]);
    expect((await transport.send(GET)).data).toBeUndefined();
  });
});

describe("certainlyRejected", () => {
  it("is true only for 4xx refusals", () => {
    for (let status = 100; status < 1000; status++) {
      const expected = status >= 400 && status < 500 && ![408, 429, 499].includes(status);
      expect(certainlyRejected(status)).toBe(expected);
    }
  });
});

describe("mayHaveSucceeded", () => {
  it("POST 401 twice (refresh did not help) did not succeed", async () => {
    const { transport } = scriptedTransport([() => json(401, {}), () => json(401, {})]);
    const error = await caught(transport.send(POST));
    expect(error).toBeInstanceOf(PivotApiError);
    expect(error.mayHaveSucceeded).toBe(false);
  });

  it.each([
    ["POST 500", POST, () => json(500, {}), true],
    ["POST 502", POST, () => json(502, {}), true],
    ["POST 503", POST, () => json(503, {}), true],
    ["POST 504", POST, () => json(504, {}), true],
    ["POST 408", POST, () => json(408, {}), true],
    ["POST 429 (a proxy may answer after forwarding)", POST, () => json(429, {}), true],
    ["POST 499", POST, () => json(499, {}), true],
    ["POST 501", POST, () => json(501, {}), true],
    ["POST 507", POST, () => json(507, {}), true],
    ["POST 520", POST, () => json(520, {}), true],
    ["POST 524 (gateway timed out after forwarding)", POST, () => json(524, {}), true],

    ["POST 403", POST, () => json(403, {}), false],
    ["POST 404", POST, () => json(404, {}), false],
    ["POST 422", POST, () => json(422, {}), false],
    ["POST 400", POST, () => json(400, {}), false],
    ["POST 409", POST, () => json(409, {}), false],
    ["GET 500", GET, () => json(500, {}), false],
    ["POST reset", POST, drop("ECONNRESET"), true],
    ["POST no code", POST, () => Promise.reject(new TypeError("fetch failed")), true],
    ["POST refused", POST, drop("ECONNREFUSED"), false],
    ["POST dns", POST, drop("ENOTFOUND"), false],
    ["POST dns again", POST, drop("EAI_AGAIN"), false],
    ["POST connect timeout", POST, drop("UND_ERR_CONNECT_TIMEOUT"), false],
    ["GET reset", GET, drop(), false],
  ] as const)("%s -> %s", async (_, request, step, expected) => {
    const { transport } = scriptedTransport([step], { retry: { maxRetries: 0 } });
    const error = await caught(transport.send(request));
    expect(error.mayHaveSucceeded).toBe(expected);
  });

  it("finds the error code deep in the cause chain, but not deeper than 5", async () => {
    const nested = (depth: number) => {
      let e: Record<string, unknown> = { code: "ECONNREFUSED" };
      for (let i = 0; i < depth; i++) e = { cause: e };
      return e;
    };
    const run = async (depth: number) => {
      const { transport } = scriptedTransport([() => Promise.reject(nested(depth))], { retry: { maxRetries: 0 } });
      return (await caught(transport.send(POST))).mayHaveSucceeded;
    };
    expect(await run(4)).toBe(false);
    expect(await run(5)).toBe(true);
    const { transport } = scriptedTransport([() => Promise.reject("string failure")], { retry: { maxRetries: 0 } });
    expect((await caught(transport.send(POST))).mayHaveSucceeded).toBe(true);
  });

  it("stays true once an earlier attempt may have succeeded", async () => {
    const { transport } = scriptedTransport([drop(), () => json(429, {}), () => json(400, { code: "bad", message: "x" })]);
    const error = await caught(transport.send(POST));
    expect((error as PivotApiError).status).toBe(400);
    expect(error.mayHaveSucceeded).toBe(true);
  });

  it("a body that fails to stream counts as a dropped connection", async () => {
    const broken = () => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error("stream reset"));
        },
      });
      return new Response(body, { status: 200 });
    };
    const { transport, calls } = scriptedTransport([broken, () => ok({ v: 1 })]);
    expect((await transport.send(POST)).data).toEqual({ v: 1 });
    expect(calls).toHaveLength(2);
    const { transport: t2 } = scriptedTransport([broken], { retry: { maxRetries: 0 } });
    const error = await caught(t2.send(POST));
    expect(error).toBeInstanceOf(PivotNetworkError);
    expect(error.message).toContain("(body)");
    expect(error.mayHaveSucceeded).toBe(true);
  });
});

describe("timeouts and aborts", () => {
  it("times out a request whose fetch never settles, even if fetch ignores the signal", async () => {
    const { transport } = scriptedTransport([hang, () => ok({ late: false })], { timeoutMs: 20 });
    const res = await transport.send(POST);
    expect(res.attempts).toBe(2);
    const { transport: t2 } = scriptedTransport([hang], { timeoutMs: 20, retry: { maxRetries: 0 } });
    const error = await caught(t2.send(POST));
    expect(error).toBeInstanceOf(PivotTimeoutError);
    expect(error.message).toContain("timed out after 20 ms (connect)");
    expect(error.mayHaveSucceeded).toBe(true);
  });

  it("times out while reading a body that never ends", async () => {
    const slowBody = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    const { transport } = scriptedTransport([slowBody], { timeoutMs: 20, retry: { maxRetries: 0 } });
    const error = await caught(transport.send(GET));
    expect(error).toBeInstanceOf(PivotTimeoutError);
    expect(error.message).toContain("(body)");
    expect(error.mayHaveSucceeded).toBe(false);
  });

  it("passes an abort signal to fetch that fires on timeout", async () => {
    let seen: AbortSignal | undefined;
    const { transport } = scriptedTransport(
      [
        (_, init) => {
          seen = init.signal ?? undefined;
          return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted by signal"))));
        },
      ],
      { timeoutMs: 10, retry: { maxRetries: 0 } },
    );
    expect(await caught(transport.send(GET))).toBeInstanceOf(PivotTimeoutError);
    expect(seen?.aborted).toBe(true);
  });

  it("does not send when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { transport, fetch } = scriptedTransport([]);
    const error = await caught(transport.send({ ...POST, signal: controller.signal }));
    expect(error).toBeInstanceOf(PivotAbortError);
    expect(error.mayHaveSucceeded).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an abort during the request is not retried and may have succeeded", async () => {
    const controller = new AbortController();
    const { transport, calls } = scriptedTransport([
      () => {
        setTimeout(() => controller.abort(new Error("user left")), 5);
        return new Promise<Response>(() => undefined);
      },
    ]);
    const error = await caught(transport.send({ ...POST, signal: controller.signal }));
    expect(error).toBeInstanceOf(PivotAbortError);
    expect(error.mayHaveSucceeded).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("an abort while waiting to retry stops the retries", async () => {
    const controller = new AbortController();
    const { transport, calls } = scriptedTransport([drop()], {
      sleep: async () => {
        controller.abort();
        throw new Error("sleep aborted");
      },
    });
    const error = await caught(transport.send({ ...POST, signal: controller.signal }));
    expect(error).toBeInstanceOf(PivotAbortError);
    expect(error.message).toContain("while waiting to retry");
    expect(error.mayHaveSucceeded).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("removes its listener from the caller signal after each attempt", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const { transport } = scriptedTransport([() => ok({})]);
    await transport.send({ ...GET, signal: controller.signal });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("logging", () => {
  it("logs attempts without secrets, tokens or bodies", async () => {
    const { logger, entries } = recordingLogger();
    const { transport } = scriptedTransport([drop(), () => json(400, { code: "bad", message: "no", error: { trace_id: "tr" } })], { logger });
    await caught(transport.send(POST));
    const text = JSON.stringify(entries);
    expect(text).not.toContain("merchant-secret-value");
    expect(text).not.toContain("token-");
    expect(text).not.toContain('"a":1');
    expect(entries.map((e) => e.level)).toEqual(["warn", "info", "warn"]);
    expect(entries[2]!.fields).toMatchObject({ operation: "t.post", status: 400, code: "bad", traceId: "tr", error: "PivotApiError" });
    const { transport: t2 } = scriptedTransport([() => ok({})], { logger });
    await t2.send(GET);
    expect(entries.at(-1)).toMatchObject({ level: "debug", message: "pivot request succeeded" });
  });

  it("a logger that throws never breaks a request", async () => {
    const { transport } = scriptedTransport([drop(), () => ok({ ok: 1 })], {
      logger: {
        log: () => {
          throw new Error("logger down");
        },
      },
    });
    expect((await transport.send(GET)).data).toEqual({ ok: 1 });
  });
});

describe("parseRetryAfter", () => {
  it.each([
    [null, undefined],
    ["0", 0],
    [" 5 ", 5000],
    ["-1", undefined],
    ["1.5", undefined],
    ["abc", undefined],
    ["Thu, 01 Jan 1970 00:00:10 GMT", 0],
    ["Thu, 01 Jan 1970 00:00:20 GMT", 10_000],
    ["Thu, 32 Jan 1970 00:00:20 GMT", undefined],
    ["1970-01-01T00:00:20Z", undefined],
    ["2026", 2_026_000],
  ])("%j", (header, expected) => {
    expect(parseRetryAfter(header, 10_000)).toBe(expected);
  });
});
