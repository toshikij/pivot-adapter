import { z } from "zod";
import { PivotResponseError } from "./errors.js";
import { parseMoney, type Money } from "./money.js";

/** Payment session statuses documented by Pivot. Unknown future values are kept as strings. */
export const PAYMENT_SESSION_STATUSES = [
  "REQUIRE_PAYMENT_METHOD",
  "REQUIRE_CONFIRMATION",
  "REQUIRE_ACTION",
  "ACTIVE",
  "PROCESSING",
  "CANCELLED",
  "EXPIRED",
  "INACTIVE",
  "PAID",
] as const;
export type PaymentSessionStatus = (typeof PAYMENT_SESSION_STATUSES)[number];

export const CHARGE_STATUSES = [
  "WAITING_FOR_USER_ACTION",
  "WAITING_FOR_AUTHENTICATION",
  "PROCESSING",
  "WAITING_FOR_CAPTURE",
  "FAILED",
  "EXPIRED",
  "SUCCESS",
] as const;
export type ChargeStatus = (typeof CHARGE_STATUSES)[number];

export const REFUND_STATUSES = ["PENDING", "WAITING_BANK_TRANSFER", "SUCCESS", "FAILED", "CANCELLED"] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

/** `string & {}` keeps autocomplete for known values while accepting new ones. */
type Open<T extends string> = T | (string & {});

const MoneySchema = z
  .object({ value: z.union([z.number(), z.string()]), currency: z.string() })
  .transform((raw, ctx): Money => {
    try {
      return parseMoney(raw);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });

const nullableString = z.string().nullable().optional();
const nullableMoney = MoneySchema.nullable().optional();
const nonEmpty = z.string().min(1);

const ChargeSchema = z.looseObject({
  id: nonEmpty,
  paymentSessionId: nullableString,
  paymentSessionClientReferenceId: nullableString,
  amount: MoneySchema,
  status: nonEmpty,
  authorizedAmount: nullableMoney,
  capturedAmount: nullableMoney,
  isCaptured: z.boolean().nullable().optional(),
  createdAt: nullableString,
  updatedAt: nullableString,
  paidAt: nullableString,
  failureCode: nullableString,
  failureMessage: nullableString,
  recommendation: nullableString,
});

type Opt<T> = T | null | undefined;

export interface Charge {
  id: string;
  paymentSessionId?: Opt<string>;
  paymentSessionClientReferenceId?: Opt<string>;
  amount: Money;
  status: Open<ChargeStatus>;
  authorizedAmount?: Opt<Money>;
  capturedAmount?: Opt<Money>;
  isCaptured?: Opt<boolean>;
  createdAt?: Opt<string>;
  updatedAt?: Opt<string>;
  paidAt?: Opt<string>;
  failureCode?: Opt<string>;
  failureMessage?: Opt<string>;
  recommendation?: Opt<string>;
  /** Everything else Pivot sent (qr, virtualAccount, ewallet, card, captureHistories, ...). */
  [key: string]: unknown;
}

const PaymentSessionSchema = z
  .looseObject({
    id: nonEmpty,
    clientReferenceId: nonEmpty,
    amount: MoneySchema,
    status: nonEmpty,
    mode: nullableString,
    paymentType: nullableString,
    autoConfirm: z.boolean().nullable().optional(),
    paymentMethod: z.looseObject({ type: nullableString }).nullable().optional(),
    paymentUrl: nullableString,
    encryptionKey: nullableString,
    expiryAt: nullableString,
    createdAt: nullableString,
    updatedAt: nullableString,
    cancelledAt: nullableString,
    cancellationReason: nullableString,
    investigationStatus: nullableString,
    customerId: nullableString,
    chargeDetails: z.array(ChargeSchema).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .transform((s) => ({ ...s, chargeDetails: s.chargeDetails ?? [] }));

export interface PaymentSession {
  id: string;
  clientReferenceId: string;
  amount: Money;
  status: Open<PaymentSessionStatus>;
  mode?: Opt<string>;
  paymentType?: Opt<string>;
  autoConfirm?: Opt<boolean>;
  paymentMethod?: Opt<{ type?: Opt<string>; [key: string]: unknown }>;
  /** Where to send the customer (REDIRECT mode, and e-wallet deep links in API mode). */
  paymentUrl?: Opt<string>;
  encryptionKey?: Opt<string>;
  expiryAt?: Opt<string>;
  createdAt?: Opt<string>;
  updatedAt?: Opt<string>;
  cancelledAt?: Opt<string>;
  cancellationReason?: Opt<string>;
  investigationStatus?: Opt<string>;
  customerId?: Opt<string>;
  /** Always an array (Pivot sends null before the first charge). */
  chargeDetails: Charge[];
  metadata?: Opt<Record<string, unknown>>;
  [key: string]: unknown;
}

const RefundSchema = z.looseObject({
  id: nonEmpty,
  clientReferenceId: nonEmpty,
  paymentSessionId: nullableString,
  chargeId: nullableString,
  capturedAmount: nullableMoney,
  isFullAmount: z.boolean().nullable().optional(),
  amount: nullableMoney,
  status: nonEmpty,
  reason: nullableString,
  description: nullableString,
  destinationType: nullableString,
  method: nullableString,
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  createdAt: nullableString,
  updatedAt: nullableString,
});

export interface Refund {
  id: string;
  clientReferenceId: string;
  paymentSessionId?: Opt<string>;
  chargeId?: Opt<string>;
  capturedAmount?: Opt<Money>;
  isFullAmount?: Opt<boolean>;
  amount?: Opt<Money>;
  status: Open<RefundStatus>;
  reason?: Opt<string>;
  description?: Opt<string>;
  destinationType?: Opt<string>;
  method?: Opt<string>;
  metadata?: Opt<Record<string, unknown>>;
  createdAt?: Opt<string>;
  updatedAt?: Opt<string>;
  [key: string]: unknown;
}

const CaptureSchema = z.looseObject({
  id: nonEmpty,
  paymentSessionId: nullableString,
  amount: nullableMoney,
  status: nonEmpty,
  releaseRemainingAmount: z.boolean().nullable().optional(),
  createdAt: nullableString,
  updatedAt: nullableString,
});

export interface Capture {
  id: string;
  paymentSessionId?: Opt<string>;
  amount?: Opt<Money>;
  status: Open<"PENDING" | "SUCCESS" | "FAILED">;
  releaseRemainingAmount?: Opt<boolean>;
  createdAt?: Opt<string>;
  updatedAt?: Opt<string>;
  [key: string]: unknown;
}

const count = z.number().int().nonnegative();
const PaginationSchema = z.object({ page: count, perPage: count, totalItems: count, totalPages: count });
export type Pagination = z.output<typeof PaginationSchema>;

const SimulationSchema = z.looseObject({ updated: z.union([z.boolean(), z.enum(["true", "false"])]) });

export const CallbackEnvelopeSchema = z.object({ event: nonEmpty, data: z.record(z.string(), z.unknown()) });

function describe(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("; ");
}

function parseWith<S extends z.ZodType>(schema: S, data: unknown, what: string, mayHaveSucceeded: boolean): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new PivotResponseError(`Unexpected ${what} from Pivot: ${describe(result.error)}`, 200, { mayHaveSucceeded });
  }
  return result.data;
}

export function parsePaymentSession(data: unknown, mayHaveSucceeded = false): PaymentSession {
  return parseWith(PaymentSessionSchema, data, "payment session", mayHaveSucceeded);
}

export function parsePaymentSessionList(data: unknown): PaymentSession[] {
  return parseWith(z.array(PaymentSessionSchema), data ?? [], "payment session list", false);
}

export function parseChargeList(data: unknown): Charge[] {
  return parseWith(z.array(ChargeSchema), data ?? [], "charge list", false);
}

export function parseRefund(data: unknown, mayHaveSucceeded = false): Refund {
  return parseWith(RefundSchema, data, "refund", mayHaveSucceeded);
}

export function parseRefundList(data: unknown): Refund[] {
  return parseWith(z.array(RefundSchema), data ?? [], "refund list", false);
}

export function parseCapture(data: unknown, mayHaveSucceeded = false): Capture {
  return parseWith(CaptureSchema, data, "capture", mayHaveSucceeded);
}

export function parsePagination(data: unknown, itemCount: number): Pagination {
  if (data === undefined || data === null) return { page: 1, perPage: itemCount, totalItems: itemCount, totalPages: itemCount === 0 ? 0 : 1 };
  return parseWith(PaginationSchema, data, "pagination", false);
}

export function parseSimulation(data: unknown): boolean {
  const parsed = parseWith(SimulationSchema, data, "simulation result", true);
  return parsed.updated === true || parsed.updated === "true";
}
