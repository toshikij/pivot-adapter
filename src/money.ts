import { PivotValidationError } from "./errors.js";

/**
 * Money is never compared or summed as floating point. Amounts are converted to
 * integer minor units (bigint) using the currency's decimals, so "10000.00",
 * 10000 and "10000" are the same IDR amount and 0.1 + 0.2 problems cannot occur.
 */
export interface Money {
  /** Amount in major units (e.g. Rupiah). Always a finite number exactly representable in minor units. */
  readonly value: number;
  /** ISO 4217 code, upper case. */
  readonly currency: string;
}

/** Decimals Pivot accepts per currency. IDR is charged in whole Rupiah. Others default to 2. */
/**
 * Minor-unit digits per ISO 4217 where they differ from 2. IDR is 0 here, as
 * Pivot requires whole Rupiah. Getting this wrong would scale amounts by 10x
 * or 100x, so the known exceptions are listed explicitly.
 */
const CURRENCY_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
  IDR: 0,
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4,
});
/** Longest amount string read; anything longer is refused before parsing. */
const MAX_AMOUNT_TEXT = 40;
const DEFAULT_DECIMALS = 2;
/**
 * At most 15 significant digits in minor units. Pivot allows 18 characters, but a
 * double only round-trips 15 decimal digits exactly, and we must never lose a
 * cent converting between number and minor units. 15 digits is ~10^15 Rupiah.
 */
const MAX_MINOR_DIGITS = 15;
export const MAX_MINOR_UNITS = 10n ** BigInt(MAX_MINOR_DIGITS) - 1n;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;

export function isCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && CURRENCY_RE.test(value);
}

export function currencyDecimals(currency: string): number {
  assertCurrency(currency);
  return Object.hasOwn(CURRENCY_DECIMALS, currency) ? (CURRENCY_DECIMALS[currency] as number) : DEFAULT_DECIMALS;
}

function assertCurrency(currency: unknown): asserts currency is string {
  if (!isCurrencyCode(currency)) {
    throw new PivotValidationError(`Invalid currency ${describeValue(currency)}: expected an upper-case ISO 4217 code`, [
      { field: "currency", message: "must be a 3-letter upper-case ISO 4217 code" },
    ]);
  }
}

/** Describes any value for an error message without ever throwing (bigint, cycles, symbols). */
export function describeValue(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  // Long strings are cut so a hostile value cannot bloat errors and logs.
  if (typeof value === "string") return value.length > 64 ? `${JSON.stringify(value.slice(0, 64))}… (${value.length} chars)` : JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return String(value);
  return Object.prototype.toString.call(value);
}

function invalidAmount(value: unknown, reason: string): PivotValidationError {
  return new PivotValidationError(`Invalid amount ${describeValue(value)}: ${reason}`, [{ field: "amount", message: reason }]);
}

function decimalString(value: number | string): string {
  if (typeof value === "string") return value;
  if (!Number.isFinite(value)) throw invalidAmount(value, "must be a finite number");
  if (value < 0 || Object.is(value, -0)) throw invalidAmount(value, "must not be negative");
  const s = String(value);
  // Exponent notation (1e21, 1e-7) is never a valid money amount here.
  if (s.includes("e")) throw invalidAmount(value, "is out of range");
  return s;
}

/**
 * Converts an amount to integer minor units. Accepts a non-negative number or a
 * plain decimal string ("10000", "10000.00"). Throws if the amount has more
 * precision than the currency allows (e.g. IDR "100.5"), is negative, not finite,
 * or longer than Pivot accepts.
 */
export function toMinorUnits(value: number | string, currency: string): bigint {
  assertCurrency(currency);
  if (typeof value !== "number" && typeof value !== "string") throw invalidAmount(value, "must be a number or decimal string");
  const text = decimalString(value);
  if (text.length > MAX_AMOUNT_TEXT) throw invalidAmount(value, "is too long");
  const match = DECIMAL_RE.exec(text);
  if (!match) throw invalidAmount(value, "must be a plain non-negative decimal");
  const whole = match[1] as string;
  const fraction = match[2] ?? "";
  const decimals = currencyDecimals(currency);
  const significantFraction = fraction.replace(/0+$/, "");
  if (significantFraction.length > decimals) {
    throw invalidAmount(value, `has more than ${decimals} decimal place(s) for ${currency}`);
  }
  const wholeDigits = whole.replace(/^0+(?=\d)/, "");
  const minorDigits = (wholeDigits + significantFraction.padEnd(decimals, "0")).replace(/^0+(?=\d)/, "");
  if (minorDigits.length > MAX_MINOR_DIGITS) throw invalidAmount(value, "is too large");
  return BigInt(minorDigits);
}

/** Converts integer minor units back to a major-unit number. */
export function fromMinorUnits(minor: bigint, currency: string): number {
  assertCurrency(currency);
  if (minor < 0n || minor > MAX_MINOR_UNITS) throw invalidAmount(minor, "is out of range");
  const decimals = currencyDecimals(currency);
  if (decimals === 0) return Number(minor);
  return Number(formatMinorUnits(minor, currency));
}

/** Formats minor units as the decimal string Pivot expects ("10000" for IDR, "12.50" for USD). */
export function formatMinorUnits(minor: bigint, currency: string): string {
  assertCurrency(currency);
  if (minor < 0n) throw invalidAmount(minor, "must not be negative");
  const decimals = currencyDecimals(currency);
  if (decimals === 0) return minor.toString();
  const digits = minor.toString().padStart(decimals + 1, "0");
  return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

/** Normalises a Pivot amount object ({ value: 10000 | "10000.00", currency: "IDR" }). */
export function parseMoney(raw: { value: unknown; currency: unknown }): Money {
  assertCurrency(raw.currency);
  if (typeof raw.value !== "number" && typeof raw.value !== "string") throw invalidAmount(raw.value, "must be a number or decimal string");
  const minor = toMinorUnits(raw.value, raw.currency);
  return Object.freeze({ value: fromMinorUnits(minor, raw.currency), currency: raw.currency });
}

/** Validates an amount the merchant wants to charge or refund: strictly positive. */
export function requirePositiveAmount(value: unknown, currency: string): bigint {
  if (typeof value !== "number" && typeof value !== "string") throw invalidAmount(value, "must be a number or decimal string");
  const minor = toMinorUnits(value, currency);
  if (minor <= 0n) throw invalidAmount(value, "must be greater than zero");
  return minor;
}

/** Exact equality: same currency and same amount in minor units. Throws on an invalid amount. */
export function moneyEquals(a: Money, b: Money): boolean {
  if (a.currency !== b.currency) return false;
  return toMinorUnits(a.value, a.currency) === toMinorUnits(b.value, b.currency);
}

/** -1, 0 or 1. Throws when the currencies differ: amounts in different currencies are not comparable. */
export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  if (a.currency !== b.currency) {
    throw new PivotValidationError(`Cannot compare ${a.currency} with ${b.currency}`, [{ field: "currency", message: "currencies differ" }]);
  }
  const x = toMinorUnits(a.value, a.currency);
  const y = toMinorUnits(b.value, b.currency);
  return x === y ? 0 : x < y ? -1 : 1;
}

/** Exact sum of amounts in one currency. Returns null for an empty list. */
export function sumMoney(items: readonly Money[]): Money | null {
  const first = items[0];
  if (!first) return null;
  let total = 0n;
  for (const item of items) {
    if (item.currency !== first.currency) {
      throw new PivotValidationError(`Cannot add ${item.currency} to ${first.currency}`, [{ field: "currency", message: "currencies differ" }]);
    }
    total += toMinorUnits(item.value, item.currency);
  }
  return Object.freeze({ value: fromMinorUnits(total, first.currency), currency: first.currency });
}
