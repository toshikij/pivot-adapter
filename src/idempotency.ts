import { createHash, randomUUID } from "node:crypto";
import { PivotValidationError } from "./errors.js";

/** Pivot's X-REQUEST-ID rule: alphanumeric, 16 to 36 characters. */
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9]{16,36}$/;

export function isValidIdempotencyKey(key: unknown): key is string {
  return typeof key === "string" && IDEMPOTENCY_KEY_RE.test(key);
}

export function assertIdempotencyKey(key: unknown): asserts key is string {
  if (!isValidIdempotencyKey(key)) {
    throw new PivotValidationError("idempotencyKey must be 16-36 alphanumeric characters", [
      { field: "idempotencyKey", message: "must match ^[A-Za-z0-9]{16,36}$" },
    ]);
  }
}

/**
 * Deterministic key for an operation on a merchant reference. The same
 * operation on the same reference always gets the same key, so a retry after a
 * crash or a lost response is deduplicated by Pivot (within its 24 h window).
 */
export function deriveIdempotencyKey(operation: string, reference: string): string {
  if (operation === "" || reference === "") {
    throw new PivotValidationError("operation and reference are required to derive an idempotency key", [
      { field: "idempotencyKey", message: "operation and reference must be non-empty" },
    ]);
  }
  return createHash("sha256").update(JSON.stringify([operation, reference])).digest("hex").slice(0, 32);
}

/** A random key, for calls that have no natural merchant reference. */
export function randomIdempotencyKey(): string {
  return randomUUID().replace(/-/g, "");
}
