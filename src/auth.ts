import { PivotResponseError } from "./errors.js";
import type { TokenProvider, Transport } from "./transport.js";

interface CachedToken {
  token: string;
  refreshAt: number;
}

export interface AccessToken {
  accessToken: string;
  expiresInSeconds: number;
}

/** Validates the data of POST /v1/access-token. */
export function parseAccessToken(data: unknown): AccessToken {
  if (typeof data !== "object" || data === null) throw new PivotResponseError("access token response has no data", 200);
  const { accessToken, expiresIn, tokenType } = data as Record<string, unknown>;
  // A bearer token goes into a header: visible ASCII only.
  if (typeof accessToken !== "string" || !/^[\x21-\x7E]+$/.test(accessToken)) {
    throw new PivotResponseError("access token response has no usable accessToken", 200);
  }
  if (tokenType !== undefined && tokenType !== null && (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer")) {
    throw new PivotResponseError(`unsupported token type ${typeof tokenType === "string" ? tokenType : typeof tokenType}`, 200);
  }
  const seconds = typeof expiresIn === "number" ? expiresIn : typeof expiresIn === "string" && /^\d+$/.test(expiresIn.trim()) ? Number(expiresIn.trim()) : NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new PivotResponseError(`access token response has an invalid expiresIn ${JSON.stringify(expiresIn)}`, 200);
  }
  return { accessToken, expiresInSeconds: seconds };
}

/**
 * Caches the OAuth access token (valid 15 minutes) and refreshes it before it
 * expires. Concurrent callers share one refresh request.
 */
export class TokenManager implements TokenProvider {
  private cached: CachedToken | undefined;
  private inflight: Promise<string> | undefined;

  constructor(
    private readonly fetchToken: () => Promise<AccessToken>,
    private readonly now: () => number,
    private readonly skewMs: number,
  ) {}

  getToken(): Promise<string> {
    const cached = this.cached;
    if (cached && this.now() < cached.refreshAt) return Promise.resolve(cached.token);
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  invalidate(token: string): void {
    if (this.cached?.token === token) this.cached = undefined;
  }

  private async refresh(): Promise<string> {
    // Measure from before the request: the token's lifetime starts when Pivot issues it.
    const requestedAt = this.now();
    const { accessToken, expiresInSeconds } = await this.fetchToken();
    const lifetimeMs = expiresInSeconds * 1000;
    const skew = Math.min(this.skewMs, Math.floor(lifetimeMs / 2));
    this.cached = { token: accessToken, refreshAt: requestedAt + lifetimeMs - skew };
    return accessToken;
  }
}

export function createTokenManager(transport: Transport, now: () => number, skewMs: number): TokenManager {
  return new TokenManager(
    async () => {
      const response = await transport.send({
        operation: "auth.accessToken",
        method: "POST",
        path: "/v1/access-token",
        body: { grantType: "client_credentials" },
        auth: "merchant",
      });
      return parseAccessToken(response.data);
    },
    now,
    skewMs,
  );
}
