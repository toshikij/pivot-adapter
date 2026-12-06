import { vi, type Mock } from "vitest";
import { PivotClient } from "../src/client.js";
import { resolveConfig, type PivotClientOptions, type PivotLogger } from "../src/config.js";
import type { CreatePaymentInput } from "../src/requests.js";
import { FakePivot } from "../src/testing/fake-pivot.js";
import { Transport, type TokenProvider } from "../src/transport.js";

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const ok = (data: unknown, extra: Record<string, unknown> = {}) => json(200, { code: "00", message: "Success", data, ...extra });

export type Step = (url: string, init: RequestInit) => Response | Promise<Response>;

export interface Recorded {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

export function recordingLogger() {
  const entries: { level: string; message: string; fields: Record<string, unknown> }[] = [];
  const logger: PivotLogger = { log: (level, message, fields) => entries.push({ level, message, fields: { ...fields } }) };
  return { logger, entries };
}

export function scriptedTransport(script: Step[], overrides: Partial<PivotClientOptions> = {}) {
  const calls: Recorded[] = [];
  const sleeps: number[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, init, headers });
    const step = script.shift();
    if (!step) throw new Error(`unexpected request ${init.method} ${url}`);
    return step(url, init);
  });
  const config = resolveConfig({
    environment: "sandbox",
    merchantId: "merchant-id",
    merchantSecret: "merchant-secret-value",
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    now: () => 1_000_000,
    retry: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    ...overrides,
  });
  const transport = new Transport(config);
  let tokenCounter = 0;
  const tokens: TokenProvider & { getToken: Mock<() => Promise<string>>; invalidate: Mock<(token: string) => void> } = {
    getToken: vi.fn(async () => `token-${++tokenCounter}`),
    invalidate: vi.fn<(token: string) => void>(),
  };
  transport.setTokenProvider(tokens);
  return { transport, calls, sleeps, tokens, fetch, config };
}

/** Rejects like a dropped socket. */
export const drop = (code = "ECONNRESET"): Step => () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("boom"), { code }) });
};

export const hang: Step = () => new Promise<Response>(() => undefined);

export function fakeClient(options: { fake?: FakePivot; overrides?: Partial<PivotClientOptions> } = {}) {
  const fake = options.fake ?? new FakePivot();
  const sleeps: number[] = [];
  const client = new PivotClient({
    ...fake.clientOptions(),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...options.overrides,
  });
  return { fake, client, sleeps };
}

let counter = 0;
export function uniqueRef(prefix = "order"): string {
  counter += 1;
  return `${prefix}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
}

export function paymentInput(overrides: Partial<CreatePaymentInput> = {}): CreatePaymentInput {
  return {
    clientReferenceId: uniqueRef(),
    amount: 49000,
    redirectUrl: {
      successReturnUrl: "https://shop.example.com/pay/success",
      failureReturnUrl: "https://shop.example.com/pay/failure",
      expirationReturnUrl: "https://shop.example.com/pay/expired",
    },
    customer: { givenName: "Rina", email: "rina@example.com" },
    orderInformation: { productDetails: [{ type: "DIGITAL", name: "Paket SKD", quantity: 1, price: 49000 }] },
    ...overrides,
  };
}

/** A minimal valid payment session as Pivot returns it. */
export function sessionData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sess-1",
    clientReferenceId: "order-1",
    amount: { value: 49000, currency: "IDR" },
    status: "REQUIRE_PAYMENT_METHOD",
    chargeDetails: null,
    ...overrides,
  };
}

export function chargeData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "charge-1",
    paymentSessionId: "sess-1",
    paymentSessionClientReferenceId: "order-1",
    amount: { value: 49000, currency: "IDR" },
    status: "SUCCESS",
    capturedAmount: { value: 49000, currency: "IDR" },
    ...overrides,
  };
}

export function refundData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "refund-1",
    clientReferenceId: "refund-ref-1",
    paymentSessionId: "sess-1",
    chargeId: "charge-1",
    capturedAmount: { value: "49000.00", currency: "IDR" },
    isFullAmount: true,
    amount: { value: "49000.00", currency: "IDR" },
    status: "PENDING",
    ...overrides,
  };
}
