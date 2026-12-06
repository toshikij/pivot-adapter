import { describe, expect, it } from "vitest";
import { worthLookingUp } from "../src/client.js";
import {
  PivotAbortError,
  PivotAmbiguousOutcomeError,
  PivotApiError,
  PivotAuthError,
  PivotCallbackError,
  PivotConfigError,
  PivotConflictError,
  PivotEnvironmentError,
  PivotError,
  PivotNetworkError,
  PivotResponseError,
  PivotTimeoutError,
  PivotValidationError,
} from "../src/errors.js";

const api = (status: number, mayHaveSucceeded = false) => new PivotApiError({ status, code: "c", message: "m", retryable: false, mayHaveSucceeded });

describe("error classes", () => {
  it("set name, cause and mayHaveSucceeded", () => {
    const cause = new Error("root");
    const cases: [PivotError, string][] = [
      [new PivotError("x"), "PivotError"],
      [new PivotConfigError("x"), "PivotConfigError"],
      [new PivotValidationError("x", []), "PivotValidationError"],
      [new PivotEnvironmentError("x"), "PivotEnvironmentError"],
      [api(400), "PivotApiError"],
      [new PivotNetworkError("x", { cause, mayHaveSucceeded: true }), "PivotNetworkError"],
      [new PivotTimeoutError("x"), "PivotTimeoutError"],
      [new PivotAbortError("x"), "PivotAbortError"],
      [new PivotResponseError("x", 200), "PivotResponseError"],
      [new PivotAuthError("x"), "PivotAuthError"],
      [new PivotConflictError("x"), "PivotConflictError"],
      [new PivotAmbiguousOutcomeError("op", "ref", cause, new Error("lookup")), "PivotAmbiguousOutcomeError"],
      [new PivotCallbackError("invalid_json", "x"), "PivotCallbackError"],
    ];
    for (const [error, name] of cases) {
      expect(error).toBeInstanceOf(PivotError);
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe(name);
    }
    expect(new PivotError("x").mayHaveSucceeded).toBe(false);
    expect(new PivotError("x").cause).toBeUndefined();
    expect(new PivotNetworkError("x", { cause, mayHaveSucceeded: true })).toMatchObject({ cause, mayHaveSucceeded: true, retryable: true });
    expect(new PivotTimeoutError("x")).toBeInstanceOf(PivotNetworkError);
    expect(new PivotResponseError("x", 200).retryable).toBe(false);
    expect(new PivotResponseError("x", 200, { retryable: true }).retryable).toBe(true);
  });

  it("PivotApiError defaults details to an empty list", () => {
    expect(api(400).details).toEqual([]);
    expect(new PivotApiError({ status: 400, code: "c", message: "m", retryable: false, mayHaveSucceeded: false, details: [{ field: "f", message: "m" }] }).details).toEqual([
      { field: "f", message: "m" },
    ]);
  });

  it("PivotAmbiguousOutcomeError explains how to recover", () => {
    const e = new PivotAmbiguousOutcomeError("payments.create", "order-1", new Error("a"), new Error("b"));
    expect(e).toMatchObject({ operation: "payments.create", clientReferenceId: "order-1", mayHaveSucceeded: true });
    expect(e.message).toContain("retry with the same clientReferenceId");
  });

  it.each([
    ["missing_api_key", 401],
    ["invalid_api_key", 401],
    ["body_too_large", 413],
    ["invalid_json", 400],
    ["invalid_payload", 400],
  ] as const)("PivotCallbackError %s answers %i", (reason, status) => {
    expect(new PivotCallbackError(reason, "x").httpStatus).toBe(status);
  });
});

describe("worthLookingUp", () => {
  it.each([
    ["not a PivotError", new Error("x"), false],
    ["a string", "x", false],
    ["undefined", undefined, false],
    ["may have succeeded", new PivotNetworkError("x", { mayHaveSucceeded: true }), true],
    ["409 conflict", api(409), true],
    ["400", api(400), false],
    ["422", api(422), false],
    ["500 that may have succeeded", api(500, true), true],
    ["validation error", new PivotValidationError("x", []), false],
    ["conflict error", new PivotConflictError("x"), false],
  ])("%s -> %s", (_, error, expected) => {
    expect(worthLookingUp(error)).toBe(expected);
  });
});
