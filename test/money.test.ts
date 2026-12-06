import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PivotValidationError } from "../src/errors.js";
import {
  MAX_MINOR_UNITS,
  compareMoney,
  currencyDecimals,
  describeValue,
  formatMinorUnits,
  fromMinorUnits,
  isCurrencyCode,
  moneyEquals,
  parseMoney,
  requirePositiveAmount,
  sumMoney,
  toMinorUnits,
} from "../src/money.js";

describe("isCurrencyCode", () => {
  it.each(["IDR", "USD", "SGD", "XXX"])("accepts %s", (c) => expect(isCurrencyCode(c)).toBe(true));
  it.each(["idr", "Idr", "ID", "IDRR", "", " IDR", "IDR ", "1DR", 360, null, undefined, {}, ["IDR"]])("rejects %j", (c) =>
    expect(isCurrencyCode(c)).toBe(false),
  );
});

describe("currencyDecimals", () => {
  it("IDR has 0 decimals, everything else 2", () => {
    expect(currencyDecimals("IDR")).toBe(0);
    expect(currencyDecimals("USD")).toBe(2);
    expect(currencyDecimals("SGD")).toBe(2);
  });
  it("throws on an invalid code", () => {
    expect(() => currencyDecimals("idr")).toThrow(PivotValidationError);
  });
});

describe("toMinorUnits", () => {
  it.each([
    [0, "IDR", 0n],
    [1, "IDR", 1n],
    [10000, "IDR", 10000n],
    ["10000", "IDR", 10000n],
    ["10000.00", "IDR", 10000n],
    ["10000.0000000", "IDR", 10000n],
    ["0010000", "IDR", 10000n],
    ["000", "IDR", 0n],
    [10000.0, "IDR", 10000n],
    [12.5, "USD", 1250n],
    ["12.5", "USD", 1250n],
    ["12.50", "USD", 1250n],
    ["12.500", "USD", 1250n],
    ["0.01", "USD", 1n],
    [0.07, "USD", 7n],
    [0.1, "USD", 10n],
    ["999999999999999", "IDR", 999999999999999n],
    ["9999999999999.99", "USD", 999999999999999n],
  ] as const)("%j %s -> %s", (value, currency, minor) => {
    expect(toMinorUnits(value, currency)).toBe(minor);
  });

  it.each([
    ["100.5", "IDR", "decimal place"],
    [100.5, "IDR", "decimal place"],
    ["0.001", "USD", "decimal place"],
    [0.001, "USD", "decimal place"],
    ["12.345", "USD", "decimal place"],
    ["-1", "IDR", "plain non-negative decimal"],
    [-1, "IDR", "negative"],
    [-0, "IDR", "negative"],
    [-0.5, "USD", "negative"],
    [Number.NaN, "IDR", "finite"],
    [Number.POSITIVE_INFINITY, "IDR", "finite"],
    [Number.NEGATIVE_INFINITY, "IDR", "finite"],
    [1e21, "IDR", "out of range"],
    [1e-7, "USD", "out of range"],
    ["1e3", "IDR", "plain non-negative decimal"],
    ["", "IDR", "plain non-negative decimal"],
    [" 100", "IDR", "plain non-negative decimal"],
    ["100 ", "IDR", "plain non-negative decimal"],
    ["1,000", "IDR", "plain non-negative decimal"],
    ["1_000", "IDR", "plain non-negative decimal"],
    ["+100", "IDR", "plain non-negative decimal"],
    [".5", "USD", "plain non-negative decimal"],
    ["5.", "USD", "plain non-negative decimal"],
    ["0x10", "IDR", "plain non-negative decimal"],
    ["Infinity", "IDR", "plain non-negative decimal"],
    ["NaN", "IDR", "plain non-negative decimal"],
    ["١٠٠", "IDR", "plain non-negative decimal"],
    ["1000000000000000", "IDR", "too large"],
    ["10000000000000.00", "USD", "too large"],
    [1e15, "IDR", "too large"],
  ] as const)("rejects %j %s (%s)", (value, currency, reason) => {
    expect(() => toMinorUnits(value, currency)).toThrow(PivotValidationError);
    expect(() => toMinorUnits(value, currency)).toThrow(reason);
  });

  it.each([null, undefined, true, {}, [], 10n])("rejects non number/string %s", (value) => {
    expect(() => toMinorUnits(value as never, "IDR")).toThrow("must be a number or decimal string");
  });

  it("rejects an invalid currency before looking at the amount", () => {
    expect(() => toMinorUnits(1, "rp")).toThrow("Invalid currency");
  });

  it("the error lists the amount field", () => {
    try {
      toMinorUnits("x", "IDR");
      expect.unreachable();
    } catch (error) {
      expect((error as PivotValidationError).issues).toEqual([{ field: "amount", message: "must be a plain non-negative decimal" }]);
    }
  });
});

describe("fromMinorUnits / formatMinorUnits", () => {
  it.each([
    [0n, "IDR", 0, "0"],
    [10000n, "IDR", 10000, "10000"],
    [0n, "USD", 0, "0.00"],
    [1n, "USD", 0.01, "0.01"],
    [10n, "USD", 0.1, "0.10"],
    [1250n, "USD", 12.5, "12.50"],
    [999999999999999n, "IDR", 999999999999999, "999999999999999"],
    [999999999999999n, "USD", 9999999999999.99, "9999999999999.99"],
  ] as const)("%s %s", (minor, currency, value, formatted) => {
    expect(fromMinorUnits(minor, currency)).toBe(value);
    expect(formatMinorUnits(minor, currency)).toBe(formatted);
  });

  it("rejects negative and out-of-range minor units", () => {
    expect(() => fromMinorUnits(-1n, "IDR")).toThrow("out of range");
    expect(() => fromMinorUnits(MAX_MINOR_UNITS + 1n, "IDR")).toThrow("out of range");
    expect(() => formatMinorUnits(-1n, "USD")).toThrow("negative");
    expect(() => formatMinorUnits(1n, "usd")).toThrow("Invalid currency");
    expect(() => fromMinorUnits(1n, "usd")).toThrow("Invalid currency");
  });

  it("round-trips every minor amount exactly (IDR and USD)", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: MAX_MINOR_UNITS }), fc.constantFrom("IDR", "USD", "SGD"), (minor, currency) => {
        expect(toMinorUnits(fromMinorUnits(minor, currency), currency)).toBe(minor);
        expect(toMinorUnits(formatMinorUnits(minor, currency), currency)).toBe(minor);
      }),
      { numRuns: 2000 },
    );
  });

  it("never accepts a float that would lose precision", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e6, noNaN: true }), (value) => {
        try {
          const minor = toMinorUnits(value, "USD");
          // Accepted values must be exactly representable with 2 decimals.
          expect(Math.abs(Number(minor) / 100 - value)).toBe(0);
        } catch (error) {
          expect(error).toBeInstanceOf(PivotValidationError);
        }
      }),
      { numRuns: 2000 },
    );
  });
});

describe("describeValue", () => {
  it.each([
    [10n, "10n"],
    ["a", '"a"'],
    [1.5, "1.5"],
    [true, "true"],
    [null, "null"],
    [undefined, "undefined"],
    [{}, "[object Object]"],
    [[], "[object Array]"],
    [Symbol("s"), "[object Symbol]"],
  ])("%s", (value, text) => {
    expect(describeValue(value)).toBe(text);
  });
  it("never throws on cycles", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(describeValue(cyclic)).toBe("[object Object]");
  });
});

describe("parseMoney", () => {
  it("normalises Pivot amount objects", () => {
    expect(parseMoney({ value: "10000.00", currency: "IDR" })).toEqual({ value: 10000, currency: "IDR" });
    expect(parseMoney({ value: 10001, currency: "IDR" })).toEqual({ value: 10001, currency: "IDR" });
    expect(parseMoney({ value: "12.5", currency: "USD" })).toEqual({ value: 12.5, currency: "USD" });
    expect(Object.isFrozen(parseMoney({ value: 1, currency: "IDR" }))).toBe(true);
  });
  it.each([
    [{ value: "1", currency: "idr" }, "Invalid currency"],
    [{ value: "1", currency: undefined }, "Invalid currency"],
    [{ value: null, currency: "IDR" }, "must be a number or decimal string"],
    [{ value: true, currency: "IDR" }, "must be a number or decimal string"],
    [{ value: "10.5", currency: "IDR" }, "decimal place"],
    [{ value: -5, currency: "IDR" }, "negative"],
  ])("rejects %j", (raw, message) => {
    expect(() => parseMoney(raw)).toThrow(message);
  });
});

describe("requirePositiveAmount", () => {
  it("accepts > 0", () => {
    expect(requirePositiveAmount(1, "IDR")).toBe(1n);
    expect(requirePositiveAmount("0.01", "USD")).toBe(1n);
  });
  it.each([0, "0", "0.00", "0.000"])("rejects zero %j", (v) => {
    expect(() => requirePositiveAmount(v, "USD")).toThrow("greater than zero");
  });
  it.each([null, undefined, {}, true])("rejects %j", (v) => {
    expect(() => requirePositiveAmount(v, "IDR")).toThrow("must be a number or decimal string");
  });
});

describe("moneyEquals / compareMoney / sumMoney", () => {
  const idr = (value: number) => ({ value, currency: "IDR" });
  it("equality is exact and currency-aware", () => {
    expect(moneyEquals(idr(10000), idr(10000))).toBe(true);
    expect(moneyEquals(idr(10000), idr(10001))).toBe(false);
    expect(moneyEquals(idr(10000), { value: 10000, currency: "USD" })).toBe(false);
    // 0.1 + 0.2 is not a valid 2-decimal amount: it is refused, never "almost equal".
    expect(() => moneyEquals({ value: 0.1 + 0.2, currency: "USD" }, { value: 0.3, currency: "USD" })).toThrow(PivotValidationError);
  });
  it("0.1 + 0.2 is not silently accepted as 0.3", () => {
    expect(() => toMinorUnits(0.1 + 0.2, "USD")).toThrow("decimal place");
  });
  it("compares", () => {
    expect(compareMoney(idr(1), idr(2))).toBe(-1);
    expect(compareMoney(idr(2), idr(2))).toBe(0);
    expect(compareMoney(idr(3), idr(2))).toBe(1);
    expect(() => compareMoney(idr(1), { value: 1, currency: "USD" })).toThrow("Cannot compare IDR with USD");
  });
  it("sums exactly", () => {
    expect(sumMoney([])).toBeNull();
    expect(sumMoney([idr(1)])).toEqual(idr(1));
    expect(sumMoney([idr(5000), idr(5000), idr(1)])).toEqual(idr(10001));
    const usd = [0.1, 0.2].map((value) => ({ value, currency: "USD" }));
    expect(sumMoney(usd)).toEqual({ value: 0.3, currency: "USD" });
    expect(() => sumMoney([idr(1), { value: 1, currency: "USD" }])).toThrow("Cannot add USD to IDR");
  });
  it("sum matches bigint arithmetic for any list", () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: 0n, max: 10n ** 12n }), { maxLength: 50 }), (minors) => {
        const items = minors.map((m) => ({ value: fromMinorUnits(m, "USD"), currency: "USD" }));
        const total = minors.reduce((a, b) => a + b, 0n);
        const sum = sumMoney(items);
        if (minors.length === 0) expect(sum).toBeNull();
        else expect(toMinorUnits((sum as { value: number }).value, "USD")).toBe(total);
      }),
    );
  });
});
