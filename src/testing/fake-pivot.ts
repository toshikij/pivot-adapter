import { randomUUID } from "node:crypto";

/**
 * An in-memory imitation of the Pivot API for tests, usable as `fetch`. It
 * follows the documented behaviour (OAuth tokens, X-REQUEST-ID idempotency,
 * unique clientReferenceId, session/charge/refund states) and can inject
 * failures: dropped connections before or after Pivot processed the request,
 * timeouts, error statuses and garbled bodies.
 *
 *   const fake = new FakePivot();
 *   const client = new PivotClient({ ...fake.clientOptions(), environment: "sandbox" });
 */

type Json = Record<string, unknown>;

export type Fault =
  /** The connection fails before Pivot sees the request. */
  | { kind: "network-before" }
  /** Pivot processes the request, then the connection drops: the response is lost. */
  | { kind: "network-after" }
  /** Answer with this status (and optional envelope) without processing. */
  | { kind: "status"; status: number; code?: string; message?: string; retryAfter?: string; process?: boolean }
  /** Process, then answer 200 with a body that is not JSON. */
  | { kind: "garbled" }
  /** Never answer until the request is aborted. Set `process` to process it first. */
  | { kind: "hang"; process?: boolean };

export interface FaultRule {
  method?: string | undefined;
  /** Matches when the request path (without query) equals or matches this. */
  path?: string | RegExp | undefined;
  fault: Fault;
  /** How many matching requests to affect. Default 1. */
  times?: number | undefined;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakePivotOptions {
  merchantId?: string;
  merchantSecret?: string;
  callbackApiKey?: string;
  /** Lifetime of issued tokens in seconds. Default 900. */
  tokenTtlSeconds?: number;
  now?: () => number;
  /**
   * Whether a second refund with an existing clientReferenceId is rejected
   * (409). Default true. Pivot's docs do not say it is, so set false to prove
   * your code never relies on it.
   */
  uniqueRefundReferences?: boolean;
}

interface StoredSession extends Json {
  id: string;
  clientReferenceId: string;
  status: string;
  amount: { value: number; currency: string };
  chargeDetails: Json[] | null;
}

interface StoredRefund extends Json {
  id: string;
  clientReferenceId: string;
  status: string;
}

const BASE = "https://fake.pivot.test";

function envelope(data: unknown, pagination?: unknown): Json {
  const body: Json = { code: "00", message: "Success", data };
  if (pagination !== undefined) body.pagination = pagination;
  return body;
}

function errorBody(code: string, message: string, type = "API_ERROR"): Json {
  return { code, message, error: { type, source: "UPSTREAM", details: [], trace_id: "trace-" + code } };
}

class HttpResult {
  constructor(
    readonly status: number,
    readonly body: Json,
  ) {}
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class FakePivot {
  readonly merchantId: string;
  readonly merchantSecret: string;
  readonly callbackApiKey: string;
  readonly baseUrl = BASE;
  readonly requests: RecordedRequest[] = [];
  readonly sessions = new Map<string, StoredSession>();
  readonly refunds = new Map<string, StoredRefund>();
  private readonly tokens = new Map<string, number>();
  private readonly idempotency = new Map<string, { fingerprint: string; result: HttpResult }>();
  private readonly faults: (FaultRule & { remaining: number })[] = [];
  private readonly tokenTtlSeconds: number;
  private readonly now: () => number;
  private readonly uniqueRefundReferences: boolean;
  tokensIssued = 0;

  constructor(options: FakePivotOptions = {}) {
    this.merchantId = options.merchantId ?? "fake-merchant";
    this.merchantSecret = options.merchantSecret ?? "fake-secret";
    this.callbackApiKey = options.callbackApiKey ?? "fake-callback-key";
    this.tokenTtlSeconds = options.tokenTtlSeconds ?? 900;
    this.now = options.now ?? Date.now;
    this.uniqueRefundReferences = options.uniqueRefundReferences ?? true;
  }

  /** Options to spread into `new PivotClient(...)`. */
  clientOptions() {
    return {
      environment: "sandbox" as const,
      baseUrl: BASE,
      merchantId: this.merchantId,
      merchantSecret: this.merchantSecret,
      callbackApiKey: this.callbackApiKey,
      fetch: this.fetch,
    };
  }

  /** Queue a failure for the next matching request(s). */
  inject(rule: FaultRule): this {
    this.faults.push({ ...rule, remaining: rule.times ?? 1 });
    return this;
  }

  /** Make every issued token invalid, as if revoked. */
  revokeTokens(): void {
    this.tokens.clear();
  }

  /** The customer pays a session (any payment method). */
  pay(sessionId: string, paidAmount?: number): StoredSession {
    const session = this.mustGet(sessionId);
    const amount = { value: paidAmount ?? session.amount.value, currency: session.amount.currency };
    session.status = "PAID";
    session.updatedAt = new Date(this.now()).toISOString();
    session.chargeDetails = [this.charge(session, "SUCCESS", amount)];
    return clone(session);
  }

  /** The session expires unpaid. */
  expire(sessionId: string): StoredSession {
    const session = this.mustGet(sessionId);
    session.status = "EXPIRED";
    session.chargeDetails = (session.chargeDetails ?? []).map((c) => ({ ...c, status: "EXPIRED" }));
    return clone(session);
  }

  /** The charge is declined; Pivot cancels the session with CHARGE_FAILED. */
  fail(sessionId: string): StoredSession {
    const session = this.mustGet(sessionId);
    session.status = "CANCELLED";
    session.cancellationReason = "CHARGE_FAILED";
    session.chargeDetails = [{ ...this.charge(session, "FAILED", null), failureCode: "DECLINED_BY_CHANNEL" }];
    return clone(session);
  }

  /** Sets a refund's status (PENDING, WAITING_BANK_TRANSFER, SUCCESS, FAILED, CANCELLED). */
  setRefundStatus(refundId: string, status: string): StoredRefund {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new Error(`No refund ${refundId}`);
    refund.status = status;
    return clone(refund);
  }

  /** A callback request as Pivot would send it, for the current state of the resource. */
  callback(event: string, resourceId: string, apiKey: string = this.callbackApiKey): { headers: Record<string, string>; body: string } {
    const data = this.sessions.get(resourceId) ?? this.refunds.get(resourceId);
    if (!data) throw new Error(`No session or refund ${resourceId}`);
    return {
      headers: { "content-type": "application/json", accept: "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ event, data }),
    };
  }

  private mustGet(id: string): StoredSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No session ${id}`);
    return session;
  }

  private charge(session: StoredSession, status: string, captured: { value: number; currency: string } | null): Json {
    const at = new Date(this.now()).toISOString();
    return {
      id: randomUUID(),
      paymentSessionId: session.id,
      paymentSessionClientReferenceId: session.clientReferenceId,
      amount: session.amount,
      status,
      authorizedAmount: captured,
      capturedAmount: captured,
      isCaptured: captured !== null,
      createdAt: at,
      updatedAt: at,
      paidAt: status === "SUCCESS" ? at : null,
    };
  }

  private takeFault(method: string, path: string): Fault | undefined {
    const index = this.faults.findIndex(
      (f) => (f.method === undefined || f.method === method) && (f.path === undefined || (typeof f.path === "string" ? f.path === path : f.path.test(path))),
    );
    if (index === -1) return undefined;
    const rule = this.faults[index] as FaultRule & { remaining: number };
    rule.remaining -= 1;
    if (rule.remaining <= 0) this.faults.splice(index, 1);
    return rule.fault;
  }

  /** Use as the client's fetch. */
  readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const rawBody = typeof init.body === "string" ? init.body : undefined;
    const body: unknown = rawBody === undefined ? undefined : JSON.parse(rawBody);
    const query = Object.fromEntries(url.searchParams.entries());
    const path = url.pathname;
    this.requests.push({ method, path, query, headers, body });
    const signal = init.signal ?? undefined;

    const fault = this.takeFault(method, path);
    const dropped = () => new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    if (fault?.kind === "network-before") throw dropped();
    const processes = !((fault?.kind === "status" || fault?.kind === "hang") && fault.process !== true);
    const result = processes ? this.handle(method, path, query, headers, body ?? {}, rawBody) : undefined;
    switch (fault?.kind) {
      case "network-after":
        throw dropped();
      case "status":
        return this.respond(new HttpResult(fault.status, errorBody(fault.code ?? `http_${fault.status}`, fault.message ?? "Injected")), fault.retryAfter);
      case "garbled":
        return new Response('{"code":"00","data":{', { status: 200, headers: { "content-type": "application/json" } });
      case "hang":
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the abort reason is passed through unchanged
              reject(signal.reason);
            },
            { once: true },
          );
        });
      default:
        return this.respond(result as HttpResult);
    }
  };

  private respond(result: HttpResult, retryAfter?: string): Response {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (retryAfter !== undefined) headers["retry-after"] = retryAfter;
    return new Response(JSON.stringify(result.body), { status: result.status, headers });
  }

  private handle(method: string, path: string, query: Record<string, string>, headers: Record<string, string>, body: unknown, rawBody: string | undefined): HttpResult {
    if (method === "POST" && path === "/v1/access-token") return this.issueToken(headers);
    const auth = headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const expiresAt = this.tokens.get(token);
    if (expiresAt === undefined || expiresAt <= this.now()) {
      return new HttpResult(401, errorBody("credentials_invalid", "Access token is invalid"));
    }
    const key = headers["x-request-id"];
    if (method === "POST" && key !== undefined) {
      const fingerprint = `${path}\n${rawBody ?? ""}`;
      const previous = this.idempotency.get(key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return new HttpResult(409, errorBody("idempotency_error", "The same Idempotency-key was provided with a different payload"));
        return previous.result;
      }
      // route() never answers 5xx (those come from injected faults, which are not stored).
      const result = this.route(method, path, query, body as Json);
      this.idempotency.set(key, { fingerprint, result });
      return result;
    }
    return this.route(method, path, query, body as Json);
  }

  private issueToken(headers: Record<string, string>): HttpResult {
    if (headers["x-merchant-id"] !== this.merchantId || headers["x-merchant-secret"] !== this.merchantSecret) {
      return new HttpResult(401, errorBody("credentials_invalid", "Invalid client credentials"));
    }
    this.tokensIssued += 1;
    const token = `token-${this.tokensIssued}-${randomUUID()}`;
    this.tokens.set(token, this.now() + this.tokenTtlSeconds * 1000);
    return new HttpResult(200, envelope({ accessToken: token, expiresIn: String(this.tokenTtlSeconds), tokenType: "Bearer" }));
  }

  private route(method: string, path: string, query: Record<string, string>, body: Json): HttpResult {
    const parts = path.split("/").filter(Boolean);
    if (parts[0] === "v2" && parts[1] === "payments") {
      if (method === "POST" && parts.length === 2) return this.createSession(body);
      if (method === "POST" && parts[2] === "simulations") return this.simulate(body);
      if (method === "GET" && parts.length === 2) return this.listSessions(query);
      const session = this.sessions.get(parts[2] ?? "");
      if (!session) return new HttpResult(404, errorBody("resource_missing", "The payment session cannot be found", "GATEWAY_ERROR"));
      if (method === "GET" && parts.length === 3) return new HttpResult(200, envelope(clone(session)));
      if (method === "POST" && parts[3] === "cancel") return this.cancel(session, body);
      if (method === "POST" && parts[3] === "confirm") return this.confirm(session, body);
      if (method === "POST" && parts[3] === "capture") return this.capture(session, body);
    }
    if (method === "GET" && path === "/v2/charges") {
      const charges = [...this.sessions.values()].flatMap((s) => s.chargeDetails ?? []).filter((c) => c.paymentSessionClientReferenceId === query.clientReferenceId);
      return new HttpResult(200, envelope(clone(charges), { page: 1, perPage: 10, totalItems: charges.length, totalPages: 1 }));
    }
    if (parts[0] === "v1" && parts[1] === "refunds") {
      if (method === "POST" && parts.length === 2) return this.createRefund(body);
      if (method === "GET" && parts.length === 2) return this.listRefunds(query);
      const refund = this.refunds.get(parts[2] ?? "");
      if (method === "GET" && refund) return new HttpResult(200, envelope(clone(refund)));
      return new HttpResult(404, errorBody("resource_missing", "The refund cannot be found", "GATEWAY_ERROR"));
    }
    return new HttpResult(404, errorBody("not_found", "The requested URL does not exist", "GATEWAY_ERROR"));
  }

  private createSession(body: Json): HttpResult {
    const ref = body.clientReferenceId as string;
    if ([...this.sessions.values()].some((s) => s.clientReferenceId === ref)) {
      return new HttpResult(409, errorBody("duplicate_error", "There's already existing record with the provided details", "GATEWAY_ERROR"));
    }
    const at = new Date(this.now()).toISOString();
    const method = body.paymentMethod as Json | undefined;
    const autoConfirm = body.autoConfirm !== false;
    const session: StoredSession = {
      ...body,
      id: randomUUID(),
      clientReferenceId: ref,
      amount: body.amount as StoredSession["amount"],
      autoConfirm,
      paymentMethod: method ?? null,
      status: !method ? "REQUIRE_PAYMENT_METHOD" : autoConfirm ? "REQUIRE_ACTION" : "REQUIRE_CONFIRMATION",
      createdAt: at,
      updatedAt: at,
      expiryAt: (body.expiryAt) ?? new Date(this.now() + 15 * 60_000).toISOString(),
      chargeDetails: null,
    };
    if (body.mode !== "API") session.paymentUrl = `https://pay.fake.pivot.test/detail?token=${session.id}`;
    if (method && autoConfirm) session.chargeDetails = [this.charge(session, "WAITING_FOR_USER_ACTION", null)];
    this.sessions.set(session.id, session);
    return new HttpResult(200, envelope(clone(session)));
  }

  private listSessions(query: Record<string, string>): HttpResult {
    let items = [...this.sessions.values()];
    if (query.clientReferenceId !== undefined) items = items.filter((s) => s.clientReferenceId === query.clientReferenceId);
    return this.page(items, query);
  }

  private page(items: Json[], query: Record<string, string>): HttpResult {
    const page = Number(query.page ?? 1);
    const perPage = Number(query.perPage ?? 20);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    return new HttpResult(200, envelope(clone(slice), { page, perPage, totalItems: items.length, totalPages: Math.ceil(items.length / perPage) }));
  }

  private cancel(session: StoredSession, body: Json): HttpResult {
    if (session.status !== "REQUIRE_PAYMENT_METHOD" && session.status !== "REQUIRE_CONFIRMATION") {
      return new HttpResult(422, errorBody("api_validation_error", `cannot cancel a session in status ${session.status}`));
    }
    session.status = "CANCELLED";
    session.cancellationReason = body.cancellationReason;
    session.cancelledAt = new Date(this.now()).toISOString();
    return new HttpResult(200, envelope(clone(session)));
  }

  private confirm(session: StoredSession, body: Json): HttpResult {
    if (session.status !== "REQUIRE_CONFIRMATION" && session.status !== "REQUIRE_PAYMENT_METHOD") {
      return new HttpResult(422, errorBody("api_validation_error", "not allowed to confirm payment session"));
    }
    session.paymentMethod = body.paymentMethod;
    session.status = "REQUIRE_ACTION";
    session.chargeDetails = [this.charge(session, "WAITING_FOR_USER_ACTION", null)];
    return new HttpResult(200, envelope(clone(session)));
  }

  private capture(session: StoredSession, body: Json): HttpResult {
    const amount = (body.amount as Json | undefined) ?? session.amount;
    return new HttpResult(200, envelope({ id: randomUUID(), paymentSessionId: session.id, releaseRemainingAmount: body.releaseRemainingAmount, amount, status: "PENDING" }));
  }

  private simulate(body: Json): HttpResult {
    const session = this.sessions.get(body.paymentSessionId as string);
    if (!session) return new HttpResult(404, errorBody("resource_missing", "The payment session cannot be found", "GATEWAY_ERROR"));
    if (body.chargeStatus === "SUCCESS") this.pay(session.id);
    else this.expire(session.id);
    return new HttpResult(200, envelope({ updated: "true" }));
  }

  private createRefund(body: Json): HttpResult {
    const ref = body.clientReferenceId as string;
    if (this.uniqueRefundReferences && [...this.refunds.values()].some((r) => r.clientReferenceId === ref)) {
      return new HttpResult(409, errorBody("duplicate_error", "There's already existing record with the provided details", "GATEWAY_ERROR"));
    }
    const session = [...this.sessions.values()].find(
      (s) => s.id === body.paymentSessionId || (s.chargeDetails ?? []).some((c) => c.id === body.chargeId),
    );
    if (!session || session.status !== "PAID") return new HttpResult(422, errorBody("api_validation_error", "payment is not refundable"));
    const captured = { value: session.amount.value.toFixed(2), currency: session.amount.currency };
    const at = new Date(this.now()).toISOString();
    const refund: StoredRefund = {
      ...body,
      id: randomUUID(),
      clientReferenceId: ref,
      paymentSessionId: session.id,
      chargeId: (session.chargeDetails?.[0]?.id) ?? null,
      capturedAmount: captured,
      amount: body.isFullAmount ? captured : { value: Number((body.amount as Json).value).toFixed(2), currency: (body.amount as Json).currency },
      status: "PENDING",
      createdAt: at,
      updatedAt: at,
    };
    this.refunds.set(refund.id, refund);
    return new HttpResult(200, envelope(clone(refund)));
  }

  private listRefunds(query: Record<string, string>): HttpResult {
    let items = [...this.refunds.values()];
    if (query.clientReferenceId !== undefined) items = items.filter((r) => r.clientReferenceId === query.clientReferenceId);
    return this.page(items, query);
  }
}
