import { PivotConfigError } from "./errors.js";

export type PivotEnvironment = "sandbox" | "production";

export const PIVOT_BASE_URLS: Readonly<Record<PivotEnvironment, string>> = Object.freeze({
  production: "https://api.pivot-payment.com",
  sandbox: "https://api-stg.pivot-payment.com",
});

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Structured logger. Fields never contain secrets, tokens or request bodies. */
export interface PivotLogger {
  log(level: LogLevel, message: string, fields: Readonly<Record<string, unknown>>): void;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface RetryOptions {
  /** Retries after the first attempt. Default 3. 0 disables retries. */
  maxRetries: number;
  /** First backoff in ms. Default 300. */
  baseDelayMs: number;
  /** Upper bound for one backoff (and for Retry-After). Default 5000. */
  maxDelayMs: number;
}

export interface PivotClientOptions {
  environment: PivotEnvironment;
  /** Client ID from Dashboard > Settings > Developer Setting > Credentials. */
  merchantId: string;
  /** API key (sent as X-MERCHANT-SECRET when requesting an access token). */
  merchantSecret: string;
  /** Callback API Key, required to verify callbacks. */
  callbackApiKey?: string | undefined;
  /** Override the base URL (tests, proxies). Must be https, except for localhost. */
  baseUrl?: string | undefined;
  /** Per-attempt timeout in ms, covering the whole response body. Default 30000. */
  timeoutMs?: number | undefined;
  retry?: Partial<RetryOptions> | undefined;
  /** Refresh the access token this long before it expires. Default 60000. */
  tokenRefreshSkewMs?: number | undefined;
  fetch?: FetchLike | undefined;
  logger?: PivotLogger | undefined;
  /** Injectable clock (ms since epoch). */
  now?: (() => number) | undefined;
  /** Injectable sleep used between retries. */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** Injectable randomness in [0, 1) for backoff jitter. */
  random?: (() => number) | undefined;
}

export interface ResolvedConfig {
  readonly environment: PivotEnvironment;
  readonly baseUrl: string;
  readonly merchantId: string;
  readonly merchantSecret: string;
  readonly callbackApiKey: string | undefined;
  readonly timeoutMs: number;
  readonly retry: Readonly<RetryOptions>;
  readonly tokenRefreshSkewMs: number;
  readonly fetch: FetchLike;
  readonly logger: PivotLogger | undefined;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random: () => number;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Credentials travel in HTTP headers, which carry visible ASCII only. Anything
 * else would fail inside fetch, and fetch's error message quotes the value,
 * which would put a secret into logs. The value itself is never echoed here.
 */
function requireCredential(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new PivotConfigError(`${name} is required`);
  if (value !== value.trim()) throw new PivotConfigError(`${name} must not have leading or trailing whitespace`);
  if (!/^[\x21-\x7E]+$/.test(value)) throw new PivotConfigError(`${name} must contain only visible ASCII characters (no spaces or control characters)`);
  return value;
}

/**
 * Calls the logger without ever letting it break a payment call: a logger that
 * throws, or that returns a promise which rejects, is ignored.
 */
export function safeLog(logger: PivotLogger | undefined, level: LogLevel, message: string, fields: Record<string, unknown>): void {
  try {
    const result: unknown = logger?.log(level, message, fields);
    if (typeof result === "object" && result !== null && typeof (result as { then?: unknown }).then === "function") {
      (result as PromiseLike<unknown>).then(undefined, () => undefined);
    }
  } catch {
    // A broken logger must never break a payment call.
  }
}

function intInRange(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new PivotConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function resolveBaseUrl(environment: PivotEnvironment, override: unknown): string {
  if (override === undefined) return PIVOT_BASE_URLS[environment];
  if (typeof override !== "string") throw new PivotConfigError("baseUrl must be a string");
  let url: URL;
  try {
    url = new URL(override);
  } catch (cause) {
    throw new PivotConfigError("baseUrl is not a valid URL", { cause });
  }
  // "api.pivot-payment.com." is the same host as "api.pivot-payment.com"; refuse
  // the spelling so the sandbox/production guard below cannot be sidestepped.
  if (url.hostname.endsWith(".")) throw new PivotConfigError("baseUrl host must not end with a dot");
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new PivotConfigError("baseUrl must use https (http is allowed only for localhost)");
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new PivotConfigError("baseUrl must not contain credentials, a query or a fragment");
  }
  if (environment === "production" && url.origin === PIVOT_BASE_URLS.sandbox) {
    throw new PivotConfigError("baseUrl points to the sandbox while environment is production");
  }
  if (environment === "sandbox" && url.origin === PIVOT_BASE_URLS.production) {
    throw new PivotConfigError("baseUrl points to production while environment is sandbox");
  }
  return url.toString().replace(/\/+$/, "");
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason is passed through unchanged
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason is passed through unchanged
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function optionalFunction<T>(value: unknown, name: string, fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== "function") throw new PivotConfigError(`${name} must be a function`);
  return value as T;
}

export function resolveConfig(options: PivotClientOptions): ResolvedConfig {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard for untyped (JavaScript) callers
  if (typeof options !== "object" || options === null) throw new PivotConfigError("options are required");
  const environment = options.environment;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard for untyped (JavaScript) callers
  if (environment !== "sandbox" && environment !== "production") {
    throw new PivotConfigError('environment must be "sandbox" or "production"');
  }
  const merchantId = requireCredential(options.merchantId, "merchantId");
  const merchantSecret = requireCredential(options.merchantSecret, "merchantSecret");
  const callbackApiKey = options.callbackApiKey === undefined ? undefined : requireCredential(options.callbackApiKey, "callbackApiKey");
  const retry = options.retry === undefined ? {} : options.retry;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard for untyped (JavaScript) callers
  if (typeof retry !== "object" || retry === null) throw new PivotConfigError("retry must be an object");
  const baseDelayMs = intInRange(retry.baseDelayMs, "retry.baseDelayMs", 0, 60_000, 300);
  const maxDelayMs = intInRange(retry.maxDelayMs, "retry.maxDelayMs", 0, 300_000, 5_000);
  if (maxDelayMs < baseDelayMs) throw new PivotConfigError("retry.maxDelayMs must be >= retry.baseDelayMs");
  const globalFetch: FetchLike | undefined = typeof globalThis.fetch === "function" ? (input, init) => globalThis.fetch(input, init) : undefined;
  const fetchImpl = optionalFunction<FetchLike | undefined>(options.fetch, "fetch", globalFetch);
  if (!fetchImpl) throw new PivotConfigError("No fetch implementation available; pass options.fetch");
  const logger = options.logger;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard for untyped (JavaScript) callers
  if (logger !== undefined && (typeof logger !== "object" || logger === null || typeof logger.log !== "function")) {
    throw new PivotConfigError("logger must have a log(level, message, fields) method");
  }
  return Object.freeze({
    environment,
    baseUrl: resolveBaseUrl(environment, options.baseUrl),
    merchantId,
    merchantSecret,
    callbackApiKey,
    timeoutMs: intInRange(options.timeoutMs, "timeoutMs", 1, 600_000, 30_000),
    retry: Object.freeze({ maxRetries: intInRange(retry.maxRetries, "retry.maxRetries", 0, 10, 3), baseDelayMs, maxDelayMs }),
    tokenRefreshSkewMs: intInRange(options.tokenRefreshSkewMs, "tokenRefreshSkewMs", 0, 600_000, 60_000),
    fetch: fetchImpl,
    logger,
    now: optionalFunction(options.now, "now", Date.now),
    sleep: optionalFunction(options.sleep, "sleep", defaultSleep),
    random: optionalFunction(options.random, "random", Math.random),
  });
}
