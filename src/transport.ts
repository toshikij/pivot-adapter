import { safeLog, type ResolvedConfig } from "./config.js";
import {
  PivotAbortError,
  PivotApiError,
  PivotAuthError,
  PivotError,
  PivotNetworkError,
  PivotResponseError,
  PivotTimeoutError,
  type PivotErrorDetail,
} from "./errors.js";

export interface TokenProvider {
  getToken(): Promise<string>;
  invalidate(token: string): void;
}

export type HttpMethod = "GET" | "POST";

export interface TransportRequest {
  /** Name used in logs, e.g. "payments.create". */
  operation: string;
  method: HttpMethod;
  /** Path below the base URL, already URL-encoded, starting with "/". */
  path: string;
  query?: Readonly<Record<string, string | number | undefined>> | undefined;
  body?: unknown;
  /** Sent as X-REQUEST-ID. The same key is reused on every retry of this request. */
  idempotencyKey?: string | undefined;
  /** "token": Bearer access token. "merchant": X-MERCHANT-ID / X-MERCHANT-SECRET. */
  auth: "token" | "merchant";
  signal?: AbortSignal | undefined;
}

export interface Pagination {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
}

export interface TransportResponse {
  status: number;
  data: unknown;
  pagination: unknown;
  attempts: number;
}

/** Network failures where the request certainly never reached a server. */
const PRE_CONNECT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ERR_INVALID_URL", "UND_ERR_CONNECT_TIMEOUT"]);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
/**
 * Whether an error status proves Pivot did NOT do the work. Only a 4xx where
 * the server refused the request qualifies. Everything else (5xx, gateway
 * errors such as 520-524, 408 request timeout, 429 which a proxy may send after
 * forwarding, 499 client-closed, and any status we do not expect) may have been
 * processed. Erring this way only costs a lookup; the other way risks a second
 * payment.
 */
export function certainlyRejected(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429 && status !== 499;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  try {
    for (let depth = 0; depth < 5; depth++) {
      if (typeof current !== "object" || current === null) return undefined;
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string") return code;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // A hostile value (a throwing getter): unknown, so treated as "may have been sent".
  }
  return undefined;
}

/** Resolves like `promise`, but rejects with `ABORTED` as soon as `signal` aborts. */
const ABORTED = Symbol("aborted");
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- internal marker, never escapes send()
      reject(ABORTED);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- passed through unchanged
        reject(error);
      },
    );
  });
}

function parseDetails(value: unknown): PivotErrorDetail[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((d) => ({
    field: typeof d.field === "string" ? d.field : "",
    message: typeof d.message === "string" ? d.message : "",
  }));
}

/** Parses Retry-After (seconds or HTTP date) into ms, or undefined. */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  // Only the RFC 9110 IMF-fixdate form, e.g. "Sun, 06 Nov 1994 08:49:37 GMT". Date.parse
  // alone would read "-1" or "1.5" as calendar years.
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(trimmed)) return undefined;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

export class Transport {
  private tokenProvider: TokenProvider | undefined;

  constructor(private readonly config: ResolvedConfig) {}

  setTokenProvider(provider: TokenProvider): void {
    this.tokenProvider = provider;
  }

  buildUrl(path: string, query?: Readonly<Record<string, string | number | undefined>>): string {
    if (!path.startsWith("/")) throw new PivotError(`path must start with "/": ${path}`);
    const url = new URL(this.config.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string, fields: Record<string, unknown>): void {
    safeLog(this.config.logger, level, message, fields);
  }

  backoffMs(attempt: number, retryAfterMs: number | undefined): number {
    const { baseDelayMs, maxDelayMs } = this.config.retry;
    if (retryAfterMs !== undefined) return Math.min(Math.max(0, retryAfterMs), maxDelayMs);
    const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    const r = Math.min(Math.max(this.config.random(), 0), 1);
    return Math.floor(cap / 2 + (r * cap) / 2);
  }

  /**
   * Sends a request, retrying transient failures (network errors, timeouts, 408,
   * 429, 5xx) with backoff. Every attempt carries the same idempotency key, so a
   * retry of a request Pivot already processed returns the original result
   * instead of doing the work twice.
   */
  async send(request: TransportRequest): Promise<TransportResponse> {
    let url: string;
    let bodyText: string | undefined;
    try {
      url = this.buildUrl(request.path, request.query);
      bodyText = request.body === undefined ? undefined : JSON.stringify(request.body);
    } catch (cause) {
      // Nothing was sent.
      throw new PivotError(`${request.operation}: the request could not be built`, { cause });
    }
    const sideEffects = request.method !== "GET";
    let mayHaveSucceeded = false;
    let refreshedAuth = false;
    let retries = 0;
    for (let attempt = 1; ; attempt++) {
      if (request.signal?.aborted) {
        throw new PivotAbortError(`${request.operation} aborted`, { cause: request.signal.reason, mayHaveSucceeded });
      }
      let token: string | undefined;
      if (request.auth === "token") {
        if (!this.tokenProvider) throw new PivotAuthError("No token provider configured", { mayHaveSucceeded });
        try {
          // The token may be shared with other calls, so it is not cancelled; this
          // call just stops waiting for it.
          token = await untilAborted(this.tokenProvider.getToken(), request.signal);
        } catch (cause) {
          if (cause === ABORTED) {
            throw new PivotAbortError(`${request.operation} aborted`, { cause: request.signal?.reason, mayHaveSucceeded });
          }
          throw new PivotAuthError("Could not obtain a Pivot access token", { cause, mayHaveSucceeded });
        }
        // The caller may have aborted while the token arrived: do not send.
        if (request.signal?.aborted) {
          throw new PivotAbortError(`${request.operation} aborted`, { cause: request.signal.reason, mayHaveSucceeded });
        }
      }
      const headers: Record<string, string> = { Accept: "application/json" };
      if (bodyText !== undefined) headers["Content-Type"] = "application/json";
      if (request.idempotencyKey !== undefined) headers["X-REQUEST-ID"] = request.idempotencyKey;
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      else {
        headers["X-MERCHANT-ID"] = this.config.merchantId;
        headers["X-MERCHANT-SECRET"] = this.config.merchantSecret;
      }

      const started = this.config.now();
      const outcome = await this.attempt(url, request, headers, bodyText, sideEffects, mayHaveSucceeded);
      const durationMs = this.config.now() - started;
      if (outcome.ok) {
        this.log("debug", "pivot request succeeded", { operation: request.operation, method: request.method, status: outcome.response.status, attempt, durationMs });
        return { ...outcome.response, attempts: attempt };
      }
      const error = outcome.error;
      mayHaveSucceeded = error.mayHaveSucceeded;
      const status = error instanceof PivotApiError || error instanceof PivotResponseError ? error.status : undefined;
      this.log("warn", "pivot request failed", {
        operation: request.operation,
        method: request.method,
        attempt,
        durationMs,
        status,
        error: error.name,
        code: error instanceof PivotApiError ? error.code : undefined,
        traceId: error instanceof PivotApiError ? error.traceId : undefined,
      });

      if (error instanceof PivotApiError && error.status === 401 && token !== undefined && !refreshedAuth) {
        // The token may have been revoked or expired early: get a fresh one once.
        refreshedAuth = true;
        this.tokenProvider?.invalidate(token);
        continue;
      }
      const retryable =
        error instanceof PivotNetworkError ||
        (error instanceof PivotApiError && error.retryable) ||
        (error instanceof PivotResponseError && error.retryable);
      if (!retryable || retries >= this.config.retry.maxRetries) throw error;
      retries++;
      const delay = this.backoffMs(retries, outcome.retryAfterMs);
      this.log("info", "pivot request retrying", { operation: request.operation, attempt, delayMs: delay });
      try {
        await this.config.sleep(delay, request.signal);
      } catch (cause) {
        throw new PivotAbortError(`${request.operation} aborted while waiting to retry`, { cause, mayHaveSucceeded });
      }
    }
  }

  private async attempt(
    url: string,
    request: TransportRequest,
    headers: Record<string, string>,
    bodyText: string | undefined,
    sideEffects: boolean,
    priorMayHaveSucceeded: boolean,
  ): Promise<{ ok: true; response: Omit<TransportResponse, "attempts"> } | { ok: false; error: PivotError; retryAfterMs?: number | undefined }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("timeout"));
    }, this.config.timeoutMs);
    const onCallerAbort = () => {
      controller.abort(request.signal?.reason);
    };
    request.signal?.addEventListener("abort", onCallerAbort, { once: true });
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason is passed through unchanged
          reject(controller.signal.reason);
        },
        { once: true },
      );
    });
    // Avoid an unhandled rejection when the request finishes first.
    aborted.catch(() => undefined);

    const networkFailure = (cause: unknown, stage: string): PivotError => {
      if (request.signal?.aborted) {
        return new PivotAbortError(`${request.operation} aborted`, { cause, mayHaveSucceeded: priorMayHaveSucceeded || sideEffects });
      }
      if (timedOut) {
        return new PivotTimeoutError(`${request.operation} timed out after ${this.config.timeoutMs} ms (${stage})`, {
          cause,
          mayHaveSucceeded: priorMayHaveSucceeded || sideEffects,
        });
      }
      const preConnect = stage === "connect" && PRE_CONNECT_CODES.has(errorCode(cause) ?? "");
      return new PivotNetworkError(`${request.operation} network error (${stage})`, {
        cause,
        mayHaveSucceeded: priorMayHaveSucceeded || (sideEffects && !preConnect),
      });
    };

    try {
      let response: Response;
      try {
        const init: RequestInit = { method: request.method, headers, signal: controller.signal, redirect: "error" };
        if (bodyText !== undefined) init.body = bodyText;
        response = await Promise.race([this.config.fetch(url, init), aborted]);
      } catch (cause) {
        return { ok: false, error: networkFailure(cause, "connect") };
      }
      let text: string;
      try {
        text = await Promise.race([response.text(), aborted]);
      } catch (cause) {
        return { ok: false, error: networkFailure(cause, "body") };
      }
      return this.interpret(response, text, request, sideEffects, priorMayHaveSucceeded);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private interpret(
    response: Response,
    text: string,
    request: TransportRequest,
    sideEffects: boolean,
    prior: boolean,
  ): { ok: true; response: Omit<TransportResponse, "attempts"> } | { ok: false; error: PivotError; retryAfterMs?: number | undefined } {
    const status = response.status;
    const success = status >= 200 && status < 300;
    let json: unknown;
    let parsed = false;
    if (text.trim() !== "") {
      try {
        json = JSON.parse(text);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    const envelope = parsed && isRecord(json) ? json : undefined;

    if (success) {
      if (!parsed) {
        return {
          ok: false,
          error: new PivotResponseError(`${request.operation}: HTTP ${status} with a body that is not JSON`, status, {
            mayHaveSucceeded: prior || sideEffects,
            retryable: true,
          }),
        };
      }
      if (!envelope || typeof envelope.code !== "string") {
        return {
          ok: false,
          error: new PivotResponseError(`${request.operation}: HTTP ${status} without a response code`, status, { mayHaveSucceeded: prior || sideEffects }),
        };
      }
      if (envelope.code !== "00") {
        return { ok: false, error: this.apiError(status, envelope, response, sideEffects, prior, false) };
      }
      return { ok: true, response: { status, data: envelope.data, pagination: envelope.pagination } };
    }

    const retryable = RETRYABLE_STATUS.has(status);
    const retryAfterMs = retryable ? parseRetryAfter(response.headers.get("retry-after"), this.config.now()) : undefined;
    return { ok: false, error: this.apiError(status, envelope ?? {}, response, sideEffects, prior, retryable), retryAfterMs };
  }

  private apiError(
    status: number,
    envelope: Record<string, unknown>,
    response: Response,
    sideEffects: boolean,
    prior: boolean,
    retryable: boolean,
  ): PivotApiError {
    const err = isRecord(envelope.error) ? envelope.error : {};
    const code = optionalString(envelope.code) ?? `http_${status}`;
    const message = optionalString(envelope.message) ?? (response.statusText || "Request failed");
    const success = status >= 200 && status < 300;
    return new PivotApiError({
      status,
      code,
      message,
      type: optionalString(err.type),
      source: optionalString(err.source),
      details: parseDetails(err.details),
      traceId: optionalString(err.trace_id) ?? optionalString(err.traceId) ?? optionalString(response.headers.get("x-trace-id")),
      requestId: optionalString(response.headers.get("x-request-id")),
      retryable,
      mayHaveSucceeded: prior || (sideEffects && (success || !certainlyRejected(status))),
    });
  }
}
