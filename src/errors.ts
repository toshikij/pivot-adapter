/**
 * Every error this library throws is a PivotError. Catch the subclasses to
 * decide what to do; `mayHaveSucceeded` tells you whether money could have
 * moved even though the call failed.
 */

export interface PivotErrorDetail {
  field: string;
  message: string;
}

export class PivotError extends Error {
  /**
   * True when the request may have reached Pivot and been processed even though
   * we did not get a usable answer (timeout, dropped connection, 5xx). Treat the
   * outcome as unknown: look the resource up before acting, never assume it failed.
   */
  readonly mayHaveSucceeded: boolean;

  constructor(message: string, options: { cause?: unknown; mayHaveSucceeded?: boolean } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.mayHaveSucceeded = options.mayHaveSucceeded ?? false;
  }
}

/** The client was constructed with invalid options. Nothing was sent. */
export class PivotConfigError extends PivotError {}

/** An input failed local validation. Nothing was sent to Pivot. */
export class PivotValidationError extends PivotError {
  readonly issues: readonly PivotErrorDetail[];

  constructor(message: string, issues: readonly PivotErrorDetail[]) {
    super(message);
    this.issues = issues;
  }
}

/** The operation is not allowed in this environment (e.g. simulation in production). Nothing was sent. */
export class PivotEnvironmentError extends PivotError {}

export interface PivotApiErrorInit {
  status: number;
  code: string;
  message: string;
  type?: string | undefined;
  source?: string | undefined;
  details?: readonly PivotErrorDetail[] | undefined;
  traceId?: string | undefined;
  requestId?: string | undefined;
  retryable: boolean;
  mayHaveSucceeded: boolean;
}

/** Pivot answered with an error response (HTTP status not 2xx, or a non-"00" code). */
export class PivotApiError extends PivotError {
  readonly status: number;
  readonly code: string;
  readonly type: string | undefined;
  readonly source: string | undefined;
  readonly details: readonly PivotErrorDetail[];
  readonly traceId: string | undefined;
  readonly requestId: string | undefined;
  readonly retryable: boolean;

  constructor(init: PivotApiErrorInit) {
    super(`Pivot API error ${init.status} ${init.code}: ${init.message}`, { mayHaveSucceeded: init.mayHaveSucceeded });
    this.status = init.status;
    this.code = init.code;
    this.type = init.type;
    this.source = init.source;
    this.details = init.details ?? [];
    this.traceId = init.traceId;
    this.requestId = init.requestId;
    this.retryable = init.retryable;
  }
}

/** The connection failed or dropped before a complete response arrived. */
export class PivotNetworkError extends PivotError {
  readonly retryable = true;
}

/** No complete response within the per-attempt timeout. */
export class PivotTimeoutError extends PivotNetworkError {}

/** The caller's AbortSignal fired. Not retried. */
export class PivotAbortError extends PivotError {}

/** Pivot answered 2xx but the body is not what the API documents. */
export class PivotResponseError extends PivotError {
  readonly status: number;
  /** True when the body could not be read as JSON at all (likely truncated in transit). */
  readonly retryable: boolean;

  constructor(message: string, status: number, options: { cause?: unknown; mayHaveSucceeded?: boolean; retryable?: boolean } = {}) {
    super(message, options);
    this.status = status;
    this.retryable = options.retryable ?? false;
  }
}

/** An access token could not be obtained. The request it was for was not sent. */
export class PivotAuthError extends PivotError {}

/**
 * A resource Pivot returned does not match what we asked for (for example a
 * clientReferenceId that is already used for a different amount). Never act on it.
 */
/**
 * Pivot holds a resource for this reference that does not match what you asked
 * for (another amount, target or reference), or returned something other than
 * what was asked for. A resource exists, so `mayHaveSucceeded` is true: never
 * "fix" this by retrying with a new reference. A human has to look.
 */
export class PivotConflictError extends PivotError {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, { ...options, mayHaveSucceeded: true });
  }
}

/**
 * The session is in a state where the requested change can no longer happen
 * (e.g. cancelling a session the customer already paid). Definite: nothing
 * changed, and `session` is the current state from Pivot.
 */
export class PivotStateError extends PivotError {
  readonly session: unknown;

  constructor(message: string, session: unknown, options: { cause?: unknown } = {}) {
    super(message, { ...options, mayHaveSucceeded: false });
    this.session = session;
  }
}

/**
 * The call may or may not have taken effect, and looking it up also failed.
 * Retry later with the SAME clientReferenceId: Pivot rejects duplicates, so a
 * retry can never charge or refund twice.
 */
export class PivotAmbiguousOutcomeError extends PivotError {
  readonly operation: string;
  readonly clientReferenceId: string;
  readonly lookupError: unknown;

  constructor(operation: string, clientReferenceId: string, cause: unknown, lookupError: unknown) {
    super(
      `${operation} for clientReferenceId ${clientReferenceId} has an unknown outcome and the lookup failed; retry with the same clientReferenceId`,
      { cause, mayHaveSucceeded: true },
    );
    this.operation = operation;
    this.clientReferenceId = clientReferenceId;
    this.lookupError = lookupError;
  }
}

export type CallbackRejectReason = "missing_api_key" | "invalid_api_key" | "body_too_large" | "invalid_json" | "invalid_payload";

/** A callback did not pass verification. Answer it with 401 (key) or 400 (body). */
export class PivotCallbackError extends PivotError {
  readonly reason: CallbackRejectReason;

  constructor(reason: CallbackRejectReason, message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.reason = reason;
  }

  /** The HTTP status to answer the callback with. */
  get httpStatus(): 400 | 401 | 413 {
    if (this.reason === "missing_api_key" || this.reason === "invalid_api_key") return 401;
    if (this.reason === "body_too_large") return 413;
    return 400;
  }
}
