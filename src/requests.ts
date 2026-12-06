import { z } from "zod";
import { PivotValidationError } from "./errors.js";
import { assertIdempotencyKey } from "./idempotency.js";
import { formatMinorUnits, isCurrencyCode, requirePositiveAmount, toMinorUnits } from "./money.js";

/**
 * Input types and validation. Everything is checked before anything is sent:
 * a call that fails validation never reaches Pivot.
 */

export const CLIENT_REFERENCE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const RESOURCE_ID_RE = /^[A-Za-z0-9_-]{1,255}$/;

export type PaymentMethodType = "QR" | "VIRTUAL_ACCOUNT" | "EWALLET" | "CARD";
export type PaymentMode = "REDIRECT" | "API";
export type ProductType = "PHYSICAL" | "DIGITAL" | "SERVICE";
export type CancellationReason = "REQUESTED_BY_CUSTOMER" | "DUPLICATED" | "VOID_SESSION";
export type RefundReason = "SUSPECT_FRAUDULENT" | "DUPLICATE" | "REQUESTED_BY_CUSTOMER" | "CANCELLATION" | "OTHERS";
export type RefundMethod = "AUTO" | "TRANSFER_ONLY";
type JsonPrimitive = string | number | boolean | null;

export interface PaymentMethodInput {
  type: PaymentMethodType;
  /** Card data: only `encryptedCard` or `token`. Raw card numbers are refused (PCI DSS). */
  card?: Record<string, unknown> | undefined;
  virtualAccount?: Record<string, unknown> | undefined;
  ewallet?: Record<string, unknown> | undefined;
}

export interface PhoneNumberInput {
  /** e.g. "+62" */
  countryCode: string;
  /** National number without leading 0, e.g. "8123456789". */
  number: string;
}

export interface CustomerInput {
  givenName: string;
  surname?: string | undefined;
  email?: string | undefined;
  phoneNumber?: PhoneNumberInput | undefined;
  [key: string]: unknown;
}

export interface ProductInput {
  type: ProductType;
  name?: string | undefined;
  description?: string | undefined;
  category?: string | undefined;
  subCategory?: string | undefined;
  quantity: number;
  /** Unit price in major units, same currency as the payment. */
  price: number | string;
}

export interface OrderInformationInput {
  productDetails: ProductInput[];
  billingInfo?: Record<string, unknown> | undefined;
  shippingInfo?: Record<string, unknown> | undefined;
}

export interface RedirectUrlInput {
  successReturnUrl: string;
  failureReturnUrl: string;
  expirationReturnUrl: string;
}

export interface CreatePaymentInput {
  /** Your unique reference for this payment, e.g. your order ID. Pivot rejects a second session with the same one. */
  clientReferenceId: string;
  /** Amount in major units (Rupiah). Must be > 0; IDR must be whole. */
  amount: number | string;
  /** ISO 4217, default "IDR". */
  currency?: string | undefined;
  /** "REDIRECT" (default): Pivot hosts the payment page and returns paymentUrl. "API": you render it. */
  mode?: PaymentMode | undefined;
  paymentMethod?: PaymentMethodInput | undefined;
  paymentMethodOptions?: Record<string, unknown> | undefined;
  redirectUrl: RedirectUrlInput;
  /** Send either customer or customerId. */
  customer?: CustomerInput | undefined;
  customerId?: string | undefined;
  orderInformation: OrderInformationInput;
  autoConfirm?: boolean | undefined;
  bypassStatusPage?: boolean | undefined;
  /** At most 20 characters. */
  statementDescriptor?: string | undefined;
  expirationMode?: "LOOSE" | "STRICT" | undefined;
  /** When the session expires. Must be in the future. Pivot's default is 15 minutes. */
  expiryAt?: Date | string | undefined;
  saveForFutureUse?: boolean | undefined;
  showSavedPayment?: boolean | undefined;
  metadata?: Record<string, JsonPrimitive> | undefined;
  /** Override the derived X-REQUEST-ID (16-36 alphanumeric). Default: derived from clientReferenceId. */
  idempotencyKey?: string | undefined;
}

export interface TransferDestinationInput {
  channelCode: string;
  channelInformation: { accountNumber: string; accountName: string };
  /** Shown on the beneficiary statement, max 20 alphanumeric characters. */
  description?: string | undefined;
}

export interface CreateRefundInput {
  /** Your unique reference for this refund. Pivot rejects a second refund with the same one. */
  clientReferenceId: string;
  /** Refund a payment session (give exactly one of paymentSessionId or chargeId). */
  paymentSessionId?: string | undefined;
  chargeId?: string | undefined;
  /** Partial refund amount in major units. Omit for a full refund. */
  amount?: number | string | undefined;
  currency?: string | undefined;
  reason: RefundReason;
  /** Internal note, max 50 characters. */
  description?: string | undefined;
  method?: RefundMethod | undefined;
  /** Required when method is TRANSFER_ONLY. */
  transferDestination?: TransferDestinationInput | undefined;
  metadata?: Record<string, JsonPrimitive> | undefined;
  idempotencyKey?: string | undefined;
}

export interface CaptureInput {
  releaseRemainingAmount: boolean;
  amount?: number | string | undefined;
  currency?: string | undefined;
  idempotencyKey?: string | undefined;
}

export interface ConfirmPaymentInput {
  paymentMethod: PaymentMethodInput;
  paymentMethodOptions: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}

export interface SimulatePaymentInput {
  paymentSessionId: string;
  chargeStatus: "SUCCESS" | "EXPIRED";
  amount?: number | string | undefined;
  currency?: string | undefined;
}

export interface ListInput {
  page?: number | undefined;
  /** 1-100, Pivot's default is 20. */
  perPage?: number | undefined;
}

// ---------- helpers ----------

function fail(issues: z.core.$ZodIssue[]): never {
  const mapped = issues.map((i) => ({ field: i.path.map(String).join("."), message: i.message }));
  const summary = mapped
    .slice(0, 5)
    .map((m) => `${m.field || "(input)"}: ${m.message}`)
    .join("; ");
  throw new PivotValidationError(`Invalid input: ${summary}`, mapped);
}

function validate<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) fail(result.error.issues);
  return result.data;
}

const text = (min: number, max: number) => z.string().min(min).max(max);
const clientReferenceId = z.string().regex(CLIENT_REFERENCE_ID_RE, "must be 1-100 characters of A-Z, a-z, 0-9, _ or -");
const resourceId = z.string().regex(RESOURCE_ID_RE, "must be 1-255 characters of A-Z, a-z, 0-9, _ or -");
const amountValue = z.union([z.number(), z.string()]);
const currency = z.string().refine(isCurrencyCode, "must be a 3-letter upper-case ISO 4217 code");
const url = z
  .string()
  .max(255)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  }, "must be an absolute http(s) URL");
const metadata = z.record(z.string().min(1).max(100), z.union([z.string().max(1000), z.number().refine(Number.isFinite, "must be finite"), z.boolean(), z.null()]));
const looseRecord = z.record(z.string(), z.unknown());
const email = z.email();

/**
 * Raw card data must never pass through your server: it puts you in PCI DSS
 * SAQ-D scope. Keys are compared ignoring case and separators ("Number",
 * "card_number" and "cardNumber" all match), at any depth, because the API may
 * read keys case-insensitively.
 */
const RAW_CARD_KEYS = new Set([
  "number", "cardnumber", "pan", "primaryaccountnumber", "accountnumber",
  "cvc", "cvv", "cvc2", "cvv2", "cvn", "csc", "securitycode", "cardsecuritycode", "cardverificationvalue",
  "expmonth", "expyear", "expirymonth", "expiryyear", "expirationmonth", "expirationyear", "expiry", "expirydate", "expirationdate", "exp", "expdate",
  "networktokennumber", "networktokencryptogram", "cryptogram", "track1", "track2", "trackdata",
]);
const MAX_SCAN_DEPTH = 32;

function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** True for a 13-19 digit string (spaces or dashes allowed) that passes the Luhn check, i.e. looks like a card number. */
export function looksLikeCardNumber(value: unknown): boolean {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.replace(/[\s-]/g, "") : "";
  if (!/^\d{13,19}$/.test(text)) return false;
  let sum = 0;
  for (let i = 0; i < text.length; i++) {
    let digit = Number(text[text.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** Paths under `value` that carry raw card data. `checkValues` also flags card-number-like values. */
function rawCardPaths(value: unknown, path: (string | number)[], checkValues: boolean, depth = 0): (string | number)[][] {
  if (depth > MAX_SCAN_DEPTH) return [path];
  if (checkValues && looksLikeCardNumber(value)) return [path];
  if (Array.isArray(value)) return value.flatMap((item, i) => rawCardPaths(item, [...path, i], checkValues, depth + 1));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    RAW_CARD_KEYS.has(normaliseKey(key)) ? [[...path, key]] : rawCardPaths(item, [...path, key], checkValues, depth + 1),
  );
}

function refuseRawCardData(ctx: z.RefinementCtx, paymentMethod: { card?: Record<string, unknown> | undefined } | undefined, options: Record<string, unknown> | undefined): void {
  const paths = [
    ...rawCardPaths(paymentMethod?.card, ["paymentMethod", "card"], true),
    // Card options are scanned fully; other options only by key name at their top level.
    ...rawCardPaths(options?.card, ["paymentMethodOptions", "card"], true),
    ...Object.keys(options ?? {})
      .filter((key) => key !== "card" && RAW_CARD_KEYS.has(normaliseKey(key)))
      .map((key) => ["paymentMethodOptions", key]),
  ];
  for (const path of paths) ctx.addIssue({ code: "custom", path, message: "raw card data is not accepted; use encryptedCard or token" });
}

const paymentMethod = z
  .object({
    type: z.enum(["QR", "VIRTUAL_ACCOUNT", "EWALLET", "CARD"]),
    card: looseRecord.optional(),
    virtualAccount: looseRecord.optional(),
    ewallet: looseRecord.optional(),
  })
  .strict()
  .superRefine((pm, ctx) => {
    for (const key of ["card", "virtualAccount", "ewallet"] as const) {
      const expected = { card: "CARD", virtualAccount: "VIRTUAL_ACCOUNT", ewallet: "EWALLET" }[key];
      if (pm[key] !== undefined && pm.type !== expected) {
        ctx.addIssue({ code: "custom", path: [key], message: `only allowed when type is ${expected}` });
      }
    }
  });

const phoneNumber = z
  .object({
    countryCode: z.string().regex(/^\+\d{1,3}$/, 'must look like "+62"'),
    number: z.string().regex(/^[1-9]\d{4,14}$/, "must be 5-15 digits without a leading 0"),
  })
  .strict();

const customer = z.looseObject({
  givenName: text(1, 255),
  surname: text(0, 255).optional(),
  email: email.max(255).optional(),
  phoneNumber: phoneNumber.optional(),
});

const product = z
  .object({
    type: z.enum(["PHYSICAL", "DIGITAL", "SERVICE"]),
    name: text(1, 255).optional(),
    description: text(1, 255).optional(),
    category: text(1, 255).optional(),
    subCategory: text(1, 255).optional(),
    quantity: z.number().positive().max(1e15),
    price: amountValue,
  })
  .strict();

const redirectUrl = z.object({ successReturnUrl: url, failureReturnUrl: url, expirationReturnUrl: url }).strict();

const idempotencyKey = z
  .string()
  .optional()
  .superRefine((key, ctx) => {
    if (key === undefined) return;
    try {
      assertIdempotencyKey(key);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  });

function amountIssue(ctx: z.RefinementCtx, value: unknown, cur: string, path: (string | number)[]): bigint | undefined {
  try {
    return requirePositiveAmount(value, cur);
  } catch (error) {
    ctx.addIssue({ code: "custom", path, message: (error as PivotValidationError).issues.map((i) => i.message).join("; ") });
    return undefined;
  }
}

/** Formats a date as Pivot's YYYY-MM-DDTHH:MM:SSZ (UTC, no milliseconds). */
export function formatPivotDate(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

const PIVOT_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function parseDateInput(value: Date | string): Date | null {
  // zod's z.date() has already refused an Invalid Date. Years outside 0000-9999
  // cannot be written as YYYY-MM-DD.
  if (value instanceof Date) return /^\d{4}-/.test(value.toISOString()) ? value : null;
  if (!PIVOT_DATE_RE.test(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // Reject dates JavaScript silently rolls over, like 2025-02-30.
  if (formatPivotDate(date).slice(0, 19) !== value.slice(0, 19)) return null;
  return date;
}

// ---------- create payment ----------

function createPaymentSchema(now: number) {
  return z
    .object({
      clientReferenceId,
      amount: amountValue,
      currency: currency.optional(),
      mode: z.enum(["REDIRECT", "API"]).optional(),
      paymentMethod: paymentMethod.optional(),
      paymentMethodOptions: looseRecord.optional(),
      redirectUrl,
      customer: customer.optional(),
      customerId: text(1, 255).optional(),
      orderInformation: z
        .object({
          productDetails: z.array(product).min(1).max(100),
          billingInfo: looseRecord.optional(),
          shippingInfo: z.looseObject({ shippingFee: z.object({ value: amountValue, currency }).strict().optional() }).optional(),
        })
        .strict(),
      autoConfirm: z.boolean().optional(),
      bypassStatusPage: z.boolean().optional(),
      statementDescriptor: text(1, 20).optional(),
      expirationMode: z.enum(["LOOSE", "STRICT"]).optional(),
      expiryAt: z.union([z.date(), z.string()]).optional(),
      saveForFutureUse: z.boolean().optional(),
      showSavedPayment: z.boolean().optional(),
      metadata: metadata.optional(),
      idempotencyKey,
    })
    .strict()
    .superRefine((v, ctx) => {
      const cur = v.currency ?? "IDR";
      const mode = v.mode ?? "REDIRECT";
      amountIssue(ctx, v.amount, cur, ["amount"]);
      v.orderInformation.productDetails.forEach((p, index) => amountIssue(ctx, p.price, cur, ["orderInformation", "productDetails", index, "price"]));
      if (v.customer && v.customerId) ctx.addIssue({ code: "custom", path: ["customerId"], message: "send either customer or customerId, not both" });
      if (mode === "API" && !v.paymentMethod) ctx.addIssue({ code: "custom", path: ["paymentMethod"], message: "is required when mode is API" });
      if (mode === "REDIRECT" && v.paymentMethod?.card) {
        ctx.addIssue({ code: "custom", path: ["paymentMethod", "card"], message: "card data is only sent in API mode" });
      }
      if (mode === "API" && v.bypassStatusPage !== undefined) ctx.addIssue({ code: "custom", path: ["bypassStatusPage"], message: "applies only to REDIRECT mode" });
      if (mode === "API" && v.showSavedPayment !== undefined) ctx.addIssue({ code: "custom", path: ["showSavedPayment"], message: "applies only to REDIRECT mode" });
      if (v.expiryAt !== undefined) {
        const date = parseDateInput(v.expiryAt);
        if (!date) ctx.addIssue({ code: "custom", path: ["expiryAt"], message: "must be a valid date (YYYY-MM-DDTHH:MM:SSZ)" });
        // Pivot receives whole seconds: check the value that is actually sent.
        else if (Math.floor(date.getTime() / 1000) * 1000 <= now) ctx.addIssue({ code: "custom", path: ["expiryAt"], message: "must be in the future (whole seconds)" });
      }
      const fee = v.orderInformation.shippingInfo?.shippingFee;
      if (fee) {
        if (fee.currency !== cur) ctx.addIssue({ code: "custom", path: ["orderInformation", "shippingInfo", "shippingFee", "currency"], message: `must be ${cur}, the payment currency` });
        else {
          try {
            toMinorUnits(fee.value, cur);
          } catch (error) {
            ctx.addIssue({ code: "custom", path: ["orderInformation", "shippingInfo", "shippingFee", "value"], message: (error as PivotValidationError).issues.map((i) => i.message).join("; ") });
          }
        }
      }
      refuseRawCardData(ctx, v.paymentMethod, v.paymentMethodOptions);
    });
}

export interface BuiltRequest {
  body: Record<string, unknown>;
  idempotencyKey: string | undefined;
  currency: string;
  /** Requested amount in minor units, when the request carries one. */
  amountMinor: bigint | undefined;
}

function majorNumber(minor: bigint, cur: string): number {
  return Number(formatMinorUnits(minor, cur));
}

export function buildCreatePaymentRequest(input: CreatePaymentInput, now: number): BuiltRequest {
  const v = validate(createPaymentSchema(now), input);
  const cur = v.currency ?? "IDR";
  // Validated above; these cannot throw here.
  const amountMinor = requirePositiveAmount(v.amount, cur);
  const productDetails = v.orderInformation.productDetails.map((p) => ({
    ...p,
    price: { value: majorNumber(requirePositiveAmount(p.price, cur), cur), currency: cur },
  }));
  const shippingInfo = v.orderInformation.shippingInfo;
  const orderInformation: Record<string, unknown> = { ...v.orderInformation, productDetails };
  if (shippingInfo?.shippingFee) {
    orderInformation.shippingInfo = { ...shippingInfo, shippingFee: { value: majorNumber(toMinorUnits(shippingInfo.shippingFee.value, cur), cur), currency: cur } };
  }
  const body: Record<string, unknown> = {
    clientReferenceId: v.clientReferenceId,
    amount: { value: majorNumber(amountMinor, cur), currency: cur },
    paymentType: "SINGLE",
    mode: v.mode ?? "REDIRECT",
    redirectUrl: v.redirectUrl,
    orderInformation,
  };
  const optional = {
    paymentMethod: v.paymentMethod,
    paymentMethodOptions: v.paymentMethodOptions,
    customer: v.customer,
    customerId: v.customerId,
    autoConfirm: v.autoConfirm,
    bypassStatusPage: v.bypassStatusPage,
    statementDescriptor: v.statementDescriptor,
    expirationMode: v.expirationMode,
    expiryAt: v.expiryAt === undefined ? undefined : formatPivotDate(parseDateInput(v.expiryAt) as Date),
    saveForFutureUse: v.saveForFutureUse,
    showSavedPayment: v.showSavedPayment,
    metadata: v.metadata,
  };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) body[key] = value;
  return { body, idempotencyKey: v.idempotencyKey, currency: cur, amountMinor };
}

// ---------- refunds ----------

const transferDestination = z
  .object({
    channelCode: text(1, 50),
    channelInformation: z.object({ accountNumber: z.string().regex(/^\d{1,50}$/, "must be digits"), accountName: text(1, 255) }).strict(),
    description: z.string().regex(/^[A-Za-z0-9 ]{1,20}$/, "must be 1-20 letters, digits or spaces").optional(),
  })
  .strict();

const createRefundSchema = z
  .object({
    clientReferenceId,
    paymentSessionId: resourceId.optional(),
    chargeId: resourceId.optional(),
    amount: amountValue.optional(),
    currency: currency.optional(),
    reason: z.enum(["SUSPECT_FRAUDULENT", "DUPLICATE", "REQUESTED_BY_CUSTOMER", "CANCELLATION", "OTHERS"]),
    description: text(1, 50).optional(),
    method: z.enum(["AUTO", "TRANSFER_ONLY"]).optional(),
    transferDestination: transferDestination.optional(),
    metadata: metadata.optional(),
    idempotencyKey,
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.paymentSessionId === undefined) === (v.chargeId === undefined)) {
      ctx.addIssue({ code: "custom", path: ["paymentSessionId"], message: "give exactly one of paymentSessionId or chargeId" });
    }
    if (v.method === "TRANSFER_ONLY" && !v.transferDestination) {
      ctx.addIssue({ code: "custom", path: ["transferDestination"], message: "is required when method is TRANSFER_ONLY" });
    }
    if (v.amount !== undefined) amountIssue(ctx, v.amount, v.currency ?? "IDR", ["amount"]);
    else if (v.currency !== undefined) ctx.addIssue({ code: "custom", path: ["currency"], message: "only allowed with amount" });
  });

export function buildCreateRefundRequest(input: CreateRefundInput): BuiltRequest {
  const v = validate(createRefundSchema, input);
  const cur = v.currency ?? "IDR";
  const amountMinor = v.amount === undefined ? undefined : requirePositiveAmount(v.amount, cur);
  const body: Record<string, unknown> = {
    clientReferenceId: v.clientReferenceId,
    isFullAmount: amountMinor === undefined,
    reason: v.reason,
    method: v.method ?? "AUTO",
  };
  if (amountMinor !== undefined) body.amount = { value: formatMinorUnits(amountMinor, cur), currency: cur };
  const optional = {
    paymentSessionId: v.paymentSessionId,
    chargeId: v.chargeId,
    description: v.description,
    transferDestination: v.transferDestination,
    metadata: v.metadata,
  };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) body[key] = value;
  return { body, idempotencyKey: v.idempotencyKey, currency: cur, amountMinor };
}

// ---------- session operations ----------

export function validateResourceId(id: unknown, field: string): string {
  return validate(z.object({ [field]: resourceId }), { [field]: id })[field] as string;
}

export function validateClientReferenceId(id: unknown): string {
  return validate(z.object({ clientReferenceId }), { clientReferenceId: id }).clientReferenceId;
}

export function validateCancellationReason(reason: unknown): CancellationReason {
  return validate(z.object({ reason: z.enum(["REQUESTED_BY_CUSTOMER", "DUPLICATED", "VOID_SESSION"]) }), { reason }).reason;
}

const captureSchema = z
  .object({ releaseRemainingAmount: z.boolean(), amount: amountValue.optional(), currency: currency.optional(), idempotencyKey })
  .strict()
  .superRefine((v, ctx) => {
    // Two partial captures of the same amount are different captures, so a key
    // derived from the request would merge them into one. The caller names each.
    if (v.amount !== undefined && v.idempotencyKey === undefined) {
      ctx.addIssue({ code: "custom", path: ["idempotencyKey"], message: "is required for a partial capture: use one key per capture, and the same key to retry it" });
    }
    if (v.amount !== undefined) amountIssue(ctx, v.amount, v.currency ?? "IDR", ["amount"]);
    else if (v.currency !== undefined) ctx.addIssue({ code: "custom", path: ["currency"], message: "only allowed with amount" });
  });

export function buildCaptureRequest(input: CaptureInput): BuiltRequest {
  const v = validate(captureSchema, input);
  const cur = v.currency ?? "IDR";
  const amountMinor = v.amount === undefined ? undefined : requirePositiveAmount(v.amount, cur);
  const body: Record<string, unknown> = { releaseRemainingAmount: v.releaseRemainingAmount };
  if (amountMinor !== undefined) body.amount = { value: majorNumber(amountMinor, cur), currency: cur };
  return { body, idempotencyKey: v.idempotencyKey, currency: cur, amountMinor };
}

const confirmSchema = z
  .object({ paymentMethod, paymentMethodOptions: looseRecord, idempotencyKey })
  .strict()
  .superRefine((v, ctx) => {
    refuseRawCardData(ctx, v.paymentMethod, v.paymentMethodOptions);
  });

export function buildConfirmRequest(input: ConfirmPaymentInput): BuiltRequest {
  const v = validate(confirmSchema, input);
  return { body: { paymentMethod: v.paymentMethod, paymentMethodOptions: v.paymentMethodOptions }, idempotencyKey: v.idempotencyKey, currency: "IDR", amountMinor: undefined };
}

const simulateSchema = z
  .object({ paymentSessionId: resourceId, chargeStatus: z.enum(["SUCCESS", "EXPIRED"]), amount: amountValue.optional(), currency: currency.optional() })
  .strict()
  .superRefine((v, ctx) => {
    if (v.amount !== undefined) amountIssue(ctx, v.amount, v.currency ?? "IDR", ["amount"]);
    else if (v.currency !== undefined) ctx.addIssue({ code: "custom", path: ["currency"], message: "only allowed with amount" });
  });

export function buildSimulateRequest(input: SimulatePaymentInput): Record<string, unknown> {
  const v = validate(simulateSchema, input);
  const body: Record<string, unknown> = { paymentSessionId: v.paymentSessionId, chargeStatus: v.chargeStatus };
  if (v.amount !== undefined) {
    const cur = v.currency ?? "IDR";
    body.amount = { value: majorNumber(requirePositiveAmount(v.amount, cur), cur), currency: cur };
  }
  return body;
}

const listSchema = z
  .object({ page: z.number().int().min(1).max(1_000_000).optional(), perPage: z.number().int().min(1).max(100).optional() })
  .strict();

export function validateList(input: ListInput | undefined): { page?: number; perPage?: number } {
  const v = validate(listSchema, input ?? {});
  const out: { page?: number; perPage?: number } = {};
  if (v.page !== undefined) out.page = v.page;
  if (v.perPage !== undefined) out.perPage = v.perPage;
  return out;
}
