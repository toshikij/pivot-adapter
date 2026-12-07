# pivot-adapter

A TypeScript client for the [Pivot Payment](https://pivot-payment.gitbook.io/pivot-docs/api-references) gateway (owned by Paper.id). It works in any Node project; nothing in it is specific to one app.

It is built so that your stored payment state cannot drift from Pivot's:

- Every money-moving call is **idempotent**. Retrying the same call, after a crash, a timeout or a dropped connection, never creates a second payment or refund.
- Network failures are classified. The client retries the ones that are safe to retry. When it cannot tell whether Pivot processed a request, it looks the result up instead of guessing.
- Status changes go through a **state machine** that you apply with a compare-and-set. Concurrent callbacks and reconciliation jobs then cannot fulfil an order twice, and a late or out-of-order callback cannot undo a payment.
- Callbacks are authenticated in constant time. Their content is **re-fetched from the API** before anything acts on it.
- Amounts are converted to integer minor units (`bigint`) before they are compared, so there is no floating-point drift.

Contents: [Install](#install) · [Environments](#environments) · [What your app must build](#what-your-app-must-build) · [Quick start](#quick-start) · [Keeping your database in sync](#keeping-your-database-in-sync) · [Callbacks (webhooks)](#callbacks-webhooks) · [Reconciliation job](#reconciliation-job) · [Refunds](#refunds) · [Errors and network failures](#errors-and-network-failures) · [Testing your app](#testing-your-app) · [API reference](#api-reference) · [Scope](#scope) · [Development](#development)

## Install

Install straight from GitHub. npm builds the package at install time through the `prepare` script.

```bash
npm install git+ssh://git@github.com/toshikij/pivot-adapter.git#v0.1.2
```

Pin a tag or commit (`#v0.1.2`, `#<sha>`) so that a later push cannot change your payment code under you.

Requirements:

- Node.js 20.10 or later.
- An ESM project, or `await import()` from CommonJS.
- `zod` is the only runtime dependency.

## Environments

| `environment` | Base URL | Notes |
| --- | --- | --- |
| `"sandbox"` | `https://api-stg.pivot-payment.com` | `simulatePayment()` is only allowed here |
| `"production"` | `https://api.pivot-payment.com` | |

`environment` is required. It is never inferred, so a missing variable cannot silently send production traffic to the sandbox, or the other way round. A `baseUrl` that points at the other environment is refused.

```ts
import { PivotClient } from "pivot-adapter";

export const pivot = new PivotClient({
  environment: process.env.PIVOT_ENV === "production" ? "production" : "sandbox",
  merchantId: process.env.PIVOT_MERCHANT_ID!,         // Dashboard → Settings → Developer Setting → Credentials: Client ID
  merchantSecret: process.env.PIVOT_MERCHANT_SECRET!, // API key (sent as X-MERCHANT-SECRET)
  callbackApiKey: process.env.PIVOT_CALLBACK_API_KEY, // Callback API Key, needed for webhooks
});
```

Create **one client per process** and reuse it. It caches the access token and refreshes it before it expires. Concurrent calls share a single refresh.

All options:

| Option | Default | |
| --- | --- | --- |
| `environment` | required | `"sandbox"` or `"production"` |
| `merchantId`, `merchantSecret` | required | Visible ASCII only (no spaces, no line breaks): a pasted value with a trailing newline is refused instead of failing every call |
| `callbackApiKey` | none | Required to verify callbacks. Visible ASCII only, like the credentials |
| `baseUrl` | per environment | Must be `https` (plain `http` only on localhost); no query, fragment or credentials |
| `timeoutMs` | `30000` | Per attempt, including reading the body |
| `retry` | `{ maxRetries: 3, baseDelayMs: 300, maxDelayMs: 5000 }` | Exponential backoff with jitter; honours `Retry-After` |
| `tokenRefreshSkewMs` | `60000` | Refresh the token this long before it expires |
| `logger` | none | `{ log(level, message, fields) }`. Never receives secrets, tokens or bodies. A logger that throws is ignored. |
| `fetch`, `now`, `sleep`, `random` | platform | Injectable for tests |

## What your app must build

This library talks to Pivot and decides how a status may change. It has **no database and no scheduler**: it cannot remember which payments exist or wake itself up. Those belong to each app, and **every app that uses this library must build all four pieces below**. Without them, a payment can be collected by Pivot and never recorded by you.

| Piece | Lives in | Why |
| --- | --- | --- |
| Talking to Pivot, retries, idempotency, lookup recovery | this library | Same for every app |
| Transition rules, amount checks, `shouldFulfil` | this library | Same for every app |
| The reconciliation loop (`reconcilePayments`, `reconcileRefunds`): concurrency, per-record error isolation, time budget, report | this library | Same for every app |
| A payments (and refunds) table | **your app** | Only your app has a database |
| The compare-and-set write + fulfilment (the `apply` hook) | **your app** | Fulfilment (granting access, shipping) is app-specific |
| A webhook endpoint | **your app** | Only your app has an HTTP server |
| Running reconciliation on a schedule, over your unsettled rows | **your app** | Only your app has a scheduler (cron, queue, worker) and knows its rows |

Checklist:

1. **Store the payment before calling Pivot.** Insert a row with `paymentStatus = "pending"`, `amount` and `currency` *first* (its id is the `clientReferenceId`), then call `createPayment`, then save `pivotSessionId`. If the process dies between Pivot creating the session and you saving its id, the row still exists and reconciliation finds the session by `clientReferenceId`. Do the same for refunds.
2. **Apply every status change with the compare-and-set** shown in [Keeping your database in sync](#keeping-your-database-in-sync), and fulfil inside the same transaction.
3. **Expose the webhook endpoint** ([Callbacks](#callbacks-webhooks)). It is the fast path.
4. **Schedule the reconciliation job** ([Reconciliation job](#reconciliation-job)): about ten lines around `reconcilePayments` and `reconcileRefunds`. It is the safety net, and it is **not optional**: it is the only thing that catches a webhook that never arrived.

Also alert a human whenever a plan has `needsAttention`. That covers:

- a late payment;
- an amount or currency mismatch;
- a session Pivot reports as `PAID` without a successful charge;
- money collected on a session that ended unpaid (expired, cancelled);
- a paid order Pivot no longer reports as paid;
- a status this library does not know.

## Quick start

```ts
const { session } = await pivot.createPayment({
  clientReferenceId: order.id,          // your unique id: 1-100 chars of A-Z a-z 0-9 _ -
  amount: 49000,                        // major units (Rupiah); a number or a decimal string
  redirectUrl: {
    successReturnUrl: `https://app.example/orders/${order.id}`,
    failureReturnUrl: `https://app.example/orders/${order.id}?failed=1`,
    expirationReturnUrl: `https://app.example/orders/${order.id}?expired=1`,
  },
  customer: { givenName: user.name, email: user.email },
  orderInformation: {
    productDetails: [{ type: "DIGITAL", name: "Tryout package", quantity: 1, price: 49000 }],
  },
});

await db.payments.update(order.id, { pivotSessionId: session.id });
redirect(session.paymentUrl);           // REDIRECT mode (the default): Pivot hosts the payment page
```

Everything is validated **before** anything is sent, and a call that fails validation never reaches Pivot. The checks include:

- The amount is positive.
- IDR amounts are whole numbers.
- The product total cannot exceed the amount.
- `customer` and `customerId` cannot both be given.
- `expiryAt` is in the future, in whole seconds (Pivot drops fractions, so an expiry less than a second away would arrive already expired).
- URLs are `http(s)`.
- A shipping fee is in the payment currency and is a valid amount.
- Raw card data is refused anywhere in `paymentMethod.card` or `paymentMethodOptions`, by key name (`number`, `cvv`, `exp_month` and other spellings) and by value (any 13-19 digit string that passes the Luhn check).

`createPayment` is safe to call again with the same `clientReferenceId` after **any** failure:

- **Pivot answered the first call.** The retry sends the same derived `X-REQUEST-ID`, and Pivot replays its answer.
- **The first response was lost.** The client looks the session up by `clientReferenceId` and returns it with `recovered: true`.
- **The reference already belongs to a session with a different amount.** The client throws `PivotConflictError` and never returns someone else's session.

There is never more than one session per reference while Pivot remembers the `X-REQUEST-ID` (24 hours) or rejects a repeated reference. Pivot's docs describe `clientReferenceId` as unique but do not document the rejection, so do not reuse an order's reference for a new checkout days later: give each checkout attempt its own reference.

## Keeping your database in sync

Pivot is the source of truth. Your database holds a copy, so the copy needs a rule for how it changes. This library provides the rule. You provide one atomic write.

**Payment outcomes:** `pending` → `paid` | `expired` | `cancelled` | `failed`. These are derived from Pivot's session status:

- `PAID` → `paid`.
- `EXPIRED`/`INACTIVE` → `expired`.
- `CANCELLED` caused by a failed or fraudulent charge → `failed`; any other `CANCELLED` → `cancelled`.
- Everything else, including statuses this library does not know yet, → `pending`.

**Transitions** (`decidePaymentTransition(current, observed)`):

| current \ observed | pending | paid | expired / cancelled / failed |
| --- | --- | --- | --- |
| **pending** | noop | **apply** | apply |
| **paid** | ignore | noop | **conflict**: Pivot says a paid order is not paid; needs a human |
| **expired / cancelled / failed** | ignore | **late_payment**: money arrived after expiry; store `paid` and review | ignore (the first final state wins) |

The table guarantees three things:

- A stale `pending` callback, arriving after a `PAID` one, cannot move an order back.
- A paid order is never silently un-paid.
- Money that arrives late is never lost.

`syncPayment` fetches the session and plans the update. `plan.shouldFulfil` is true only when the update moves the order to `paid` **and** these all match what you expected:

- the reference;
- the currency;
- the amount;
- the collected amount (no underpayment or overpayment).

The collected amount is the sum of the **successful charges** in the session's currency. Pivot's `PAID` status alone is never taken as proof that money arrived. A `PAID` session without a successful charge gets `mismatch: "no_collected_amount"`, and `shouldFulfil` stays false.

`plan.mismatch` is one of:

| Mismatch | Meaning |
| --- | --- |
| `reference_mismatch` | The session belongs to another `clientReferenceId` |
| `currency_mismatch` | The session, or one of its successful charges, is in another currency |
| `amount_mismatch` | The session is for a different amount than you stored |
| `underpaid` / `overpaid` | Paid, but the successful charges add up to less / more |
| `no_collected_amount` | `PAID`, but no successful charge |
| `collected_but_not_paid` | The session ended unpaid, yet a charge collected money: refund it or settle it by hand |

A **late payment** (an order you closed, then paid) gets both `shouldFulfil` and `needsAttention`. Your `apply` stores `paid` and fulfils, and the alert lets a human decide whether to keep the order or refund it.

Apply the plan with a **compare-and-set** on the state you read, so two processes cannot both apply it. Write it once, as three small functions; the webhook and the reconciliation job both use them:

```ts
import type { PaymentRecord, PaymentSync } from "pivot-adapter";

// Your row → what the library needs. Extra fields (here `order`) are passed back to your hooks.
const toRecord = (order: Order) => ({
  clientReferenceId: order.id,
  paymentSessionId: order.pivotSessionId ?? undefined, // optional; otherwise found by clientReferenceId
  current: order.paymentStatus,                        // "pending" | "paid" | "expired" | "cancelled" | "failed"
  amount: order.amount,                                // what you expect to be paid
  currency: order.currency,                            // default "IDR"; always pass it if you store it
  order,
});

// Returns true if this call updated the row, false if the row had changed meanwhile.
async function applyPayment(record: PaymentRecord & { order: Order }, { plan }: PaymentSync): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Compare-and-set: only one concurrent writer gets rowCount = 1.
    const updated = await tx.execute(
      `UPDATE orders SET payment_status = $1, updated_at = now()
        WHERE id = $2 AND payment_status = $3`,
      [plan.decision.next, record.clientReferenceId, record.current],
    );
    if (updated.rowCount !== 1) return false;                 // someone else applied a change first; they own it
    if (plan.shouldFulfil) await grantAccess(tx, record.order); // in the SAME transaction as the status change
    return true;
  });
}

async function alertPayment(record: PaymentRecord, { session, plan }: PaymentSync) {
  await alertOps({ orderId: record.clientReferenceId, observed: plan.observed, decision: plan.decision, mismatch: plan.mismatch, status: session.status });
}

// Used by the webhook: sync one order now.
async function syncOrder(orderId: string) {
  const record = toRecord(await db.orders.get(orderId));
  const { session, plan } = await pivot.syncPayment(record);
  if (!session || !plan) return;                              // Pivot has no session: see "never created" under Reconciliation job
  if (plan.decision.next !== record.current) await applyPayment(record, { session, plan });
  if (plan.needsAttention) await alertPayment(record, { session, plan });
}
```

Fulfilment runs in the same transaction as the status write, guarded by the compare-and-set. It therefore runs **exactly once**, no matter how many callbacks, retries or jobs observe the payment. If the transaction fails, nothing was written, and the next callback or reconciliation run repeats the whole step.

## Callbacks (webhooks)

Configure the callback URL in the Pivot dashboard, and set `callbackApiKey` on the client to the dashboard's Callback API Key.

```ts
// Express example; any framework works. Use the RAW body.
app.post("/webhooks/pivot", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    const event = await pivot.handleCallback({ headers: req.headers, body: req.body });
    if (event.kind === "payment") await syncOrder(event.session.clientReferenceId);
    if (event.kind === "refund") await syncRefund(event.refund.clientReferenceId);
    // event.kind === "unknown": an event type this version does not know. Acknowledge it.
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof PivotCallbackError) return res.sendStatus(error.httpStatus); // 401 / 413 / 400
    res.sendStatus(500); // Pivot will retry; reconciliation also catches it
  }
});
```

`handleCallback` does the following:

1. Checks the `X-API-Key` header in constant time. It refuses a missing, wrong or conflicting header.
2. Limits the body to 1 MB and requires valid UTF-8 JSON.
3. **Fetches the session or refund from the API** and returns that copy. Anyone can POST to your URL, so the client never trusts the callback body. Use `verifyCallback()` if you only want steps 1 and 2.

Callbacks can arrive late, more than once or out of order, and that is fine: `syncOrder` is idempotent and ordered by the transition table.

Known events:

- Payments: `PAYMENT.PROCESSING`, `PAYMENT.PAID`, `CHARGE.SUCCESS`, `PAYMENT.CANCELLED`, `PAYMENT.EXPIRED`.
- Refunds: `REFUND.PENDING`, `REFUND.WAITING_BANK_TRANSFER` (Pivot's `TRANFER` spelling is accepted too), `REFUND.SUCCESS`, `REFUND.FAILED`.

## Reconciliation job

Webhooks are the fast path, not a guarantee. Even if Pivot retries a failed callback, every retry can fail: your server is down for longer than the retry window, a deploy or a bug answers 500 each time, a firewall or DNS change blocks Pivot. When that happens, nothing on your side records that a webhook was missed.

That is why the job does **not** keep a list of failed webhooks and retry them. A webhook that never reached you leaves no record to put on such a list. Instead the job walks **your own payments that are not settled yet** and asks Pivot for their current state. That list is complete by construction, because you inserted every row before calling Pivot (checklist step 1).

The loop itself ships with the library. Your app supplies the rows, the hooks from [Keeping your database in sync](#keeping-your-database-in-sync), and a schedule:

```ts
// Run every 5 minutes (cron, BullMQ, Cloud Scheduler, a setInterval in a worker...).
async function reconcile() {
  const payments = await db.orders.where({
    // Closed rows too: money can still arrive after you marked a row expired, cancelled or failed.
    paymentStatus: ["pending", "expired", "cancelled", "failed"],
    createdAfter: hoursAgo(48),             // longer than the longest expiryAt you use, plus a margin
  });
  const report = await pivot.reconcilePayments({
    payments: payments.map(toRecord),       // an array, or an (async) iterable such as a DB cursor
    apply: applyPayment,                    // the same compare-and-set the webhook uses
    onAttention: alertPayment,
    onNotFound: markNeverCreated,           // optional, see below
    concurrency: 4,                         // default 4, max 32
    timeBudgetMs: 4 * 60_000,               // stop taking new rows so the run fits its schedule
  });
  if (report.failed.length > 0 || report.stopped !== "completed") {
    log.warn("pivot reconciliation incomplete; the next run retries", report);
  }

  // Failed and cancelled refunds too: Pivot can still report one as succeeded.
  const refunds = await db.refunds.where({ status: ["pending", "failed", "cancelled"], createdAfter: daysAgo(14) });
  await pivot.reconcileRefunds({ refunds: refunds.map(toRefundRecord), apply: applyRefund, onAttention: alertRefund });
}
```

For each record, `reconcilePayments`:

1. Fetches the session, by `paymentSessionId` if given, else by `clientReferenceId`.
2. Plans the update with the transition table and the amount checks.
3. Calls `apply(record, { session, plan })` **only when the stored state must change**. Return `true` if your compare-and-set updated the row, or `false` if the row had changed meanwhile. Any other return value counts as a failure, so a forgotten `return` cannot pass silently.
4. Calls `onAttention` when the plan needs a human, after `apply`.
5. Calls `onNotFound` when Pivot has nothing for the reference.

It validates its input, then **never throws**. Everything ends up in the report:

| Field | Meaning |
| --- | --- |
| `checked` | Records taken from the source |
| `changed` / `raced` | `apply` returned true / false |
| `unchanged` | Pivot's state needed no change |
| `notFound` | Pivot has nothing for the reference |
| `needsAttention` | Plans that needed a human (also counted above) |
| `failed` | `{ clientReferenceId, stage, error }` per failure. `stage` is `sync` (network, invalid record), `apply`, `attention`, `not_found`, or `abandoned` (see `stopped`). One record failing never stops the others. |
| `stopped` | `completed`, `aborted` (your `signal`), `time_budget`, or `source_error` (your iterable threw; see `sourceError`). On a stop no new record is taken. Records already running get about one second to finish; any still running then (a hook that hangs, say) are reported with stage `abandoned`, and the run returns. |

The report is final once returned: an abandoned record that finishes later does not change it. It may still call `apply`, which is why `apply` must be the compare-and-set.

Rules for the job:

- **Use the same `apply` as the webhook.** The webhook and the job can then run at the same time, and two job instances can overlap, without fulfilling anything twice. A lock that keeps one instance running is still worth having, but only to save API calls; correctness does not depend on it.
- **Pick the window from your expiry.** A session can only become `paid` before it expires, plus late payments. Scan rows for longer than your longest `expiryAt`, then alert on any row still `pending` well after its expiry: Pivot should have expired it.
- **Include recently closed rows.** Scanning only `pending` rows misses a payment that lands after your row was marked `expired`, `cancelled` or `failed` (by a callback, or by your own `onNotFound`). Rows whose state already matches Pivot cost one lookup and count as `unchanged`.
- **Handle "never created" in `onNotFound`.** Pivot has no session for that reference: the create call never reached it. Once the row is older than your expiry, mark it `expired` with the same compare-and-set. If a session for that reference does turn up later and is paid, the transition table records it as `late_payment` and flags it, so no money is lost.
- **Reconcile refunds too**, with `reconcileRefunds` and the refund hooks from [Refunds](#refunds).
- **Watch the report.** Alert when `failed` keeps growing across runs, or when runs keep stopping on `time_budget` (the backlog is outgrowing the schedule).

With the webhook and this job in place the system is **eventually consistent even if every webhook is lost**: money Pivot collected is always found and recorded, at the latest one job interval later.

## Refunds

```ts
const { refund } = await pivot.createRefund({
  clientReferenceId: `refund-${order.id}`, // unique per refund: retrying with it never refunds twice
  paymentSessionId: order.pivotSessionId,  // or chargeId (exactly one)
  reason: "REQUESTED_BY_CUSTOMER",
  // amount: 10000,                         // omit for a full refund
});
```

`createRefund` **looks the reference up before creating anything**, and again after an ambiguous failure. So one reference never becomes two refunds, at any time and with any `idempotencyKey`, whether or not Pivot rejects a repeated reference (its docs do not say it does). What that means for you:

- A refund that already exists for the reference is returned with `recovered: true`, **whatever its status**. A reference names one refund attempt: to try again after a `failed` or `cancelled` refund, use a new reference.
- An existing refund that does not match the request (another payment, charge or amount) throws `PivotConflictError` instead of refunding again.
- If the lookup before the create fails, nothing is sent (`mayHaveSucceeded: false`).
- Do not run two `createRefund` calls for the same reference at the same time: both could look before either creates. Serialise them, for example with a lock per payment.

Refund outcomes are `pending` → `succeeded` | `failed` | `cancelled`. A refund that Pivot reports as `succeeded` is always applied, because the money has left, and is never undone automatically. A refund you had recorded as `failed` or `cancelled` that Pivot later reports as `succeeded` is applied **and** flagged with `needsAttention`.

Store the refund row before calling `createRefund`, and sync it with the same compare-and-set pattern, from both the webhook and `reconcileRefunds`:

```ts
import type { RefundRecord, RefundSync } from "pivot-adapter";

const toRefundRecord = (row: RefundRow) => ({ clientReferenceId: row.id, refundId: row.pivotRefundId ?? undefined, current: row.status });

async function applyRefund(record: RefundRecord, { plan }: RefundSync): Promise<boolean> {
  const updated = await db.execute(
    `UPDATE refunds SET status = $1, updated_at = now() WHERE id = $2 AND status = $3`,
    [plan.decision.next, record.clientReferenceId, record.current],
  );
  return updated.rowCount === 1;
}

async function alertRefund(record: RefundRecord, { refund, plan }: RefundSync) {
  await alertOps({ refundId: record.clientReferenceId, status: refund.status, decision: plan.decision, mismatch: plan.mismatch });
}

// Used by the webhook.
async function syncRefund(refundRowId: string) {
  const record = toRefundRecord(await db.refunds.get(refundRowId));
  const { refund, plan } = await pivot.syncRefund(record);
  if (!refund || !plan) return;
  if (plan.decision.next !== record.current) await applyRefund(record, { refund, plan });
  if (plan.needsAttention) await alertRefund(record, { refund, plan });
}
```

## Errors and network failures

Every error extends `PivotError` and carries **`mayHaveSucceeded`**:

- `false`: Pivot certainly did **not** perform the operation. You may fix the input and try again.
- `true`: it might have. **Retry with the same `clientReferenceId`**, or let reconciliation find out. Never retry with a new reference.

Keep the same `clientReferenceId` either way. Pivot remembers the answer to each `X-REQUEST-ID` (derived from the reference) for 24 hours, including a refusal. If you retry after a definite 4xx, for example a refund refused because the payment was not settled yet, pass a fresh `idempotencyKey` with the same reference. For refunds that is always safe, because `createRefund` looks the reference up before creating.

Once any attempt of a call may have succeeded, the error the call finally throws says `true`, whatever happened on later attempts.

| Error | When | `mayHaveSucceeded` |
| --- | --- | --- |
| `PivotValidationError` | Input rejected locally; `.issues` lists the fields | false |
| `PivotConfigError` | Bad client options | false |
| `PivotEnvironmentError` | e.g. `simulatePayment` in production | false |
| `PivotApiError` | Pivot answered with an error: `.status`, `.code`, `.details`, `.traceId`, `.requestId` | On a POST, false only for a definite refusal: a 4xx other than 408, 429 and 499. True for those, for 5xx, for unexpected statuses, and for a 2xx carrying an error code. |
| `PivotAuthError` | No access token could be obtained (e.g. wrong merchant credentials) | false |
| `PivotNetworkError` | Connection failed or dropped | false if it failed before connecting (DNS, refused); true otherwise on a POST |
| `PivotTimeoutError` | Attempt exceeded `timeoutMs` | true on a POST |
| `PivotAbortError` | Your `signal` aborted the call | true if a POST was in flight |
| `PivotResponseError` | 2xx with an unreadable body | true on a POST |
| `PivotAmbiguousOutcomeError` | The call failed in a way that may have succeeded, **and** the lookup also failed | true. Retry later with the same reference. |
| `PivotConflictError` | Pivot holds something that does not match: the reference belongs to a different amount or target, more than one resource has the reference, or Pivot returned a different resource than asked for | true. Something exists that you did not expect: a human must look; do not retry blindly. |
| `PivotStateError` | `cancelPayment` or `confirmPayment` cannot happen: the session is already paid, expired or cancelled, or was paid by another method. `.session` is the session as Pivot holds it now. | false |
| `PivotCallbackError` | Callback rejected; `.httpStatus` is the status to answer | n/a |

What the client handles for you:

- **Retries**:
  - It retries connection failures, timeouts, 408, 429, 500, 502, 503 and 504, and 2xx responses that are not JSON.
  - It waits with exponential backoff and jitter, and honours `Retry-After`.
  - Each POST keeps the same `X-REQUEST-ID` across retries, so Pivot deduplicates it.
  - Other 4xx responses are not retried.
- **Expired token (401)**: the client refreshes the token once and repeats the request. This does not count against the retry budget.
- **Lookup recovery**: after an ambiguous failure, `createPayment` and `createRefund` look the resource up by `clientReferenceId`, and `cancelPayment` and `confirmPayment` re-read the session. A lookup never answers from a partial list: if Pivot reports more items than it returned and none matches, it throws `PivotResponseError` instead of "not found".
- **Missing charges**: a final session that Pivot returns without its charges has them fetched before its state is decided, so a payment is never judged on an empty charge list.
- **Idempotency keys**: derived from the operation and reference, so retries are deduplicated. A confirm's key also covers its body, so confirming again with another method is a new request. Each partial capture needs its own `idempotencyKey`, because two captures of the same amount are two different captures.
- **Timeouts**: one timer per attempt covers the whole response, including the body. It still fires if `fetch` ignores the abort signal.
- **Redirects** are refused, so credentials never follow one.

## Testing your app

`pivot-adapter/testing` provides `FakePivot`, an in-memory Pivot that you can use as the client's `fetch`. It covers tokens, idempotency, unique references, session, charge and refund states, and callbacks. It can also inject failures.

```ts
import { PivotClient } from "pivot-adapter";
import { FakePivot } from "pivot-adapter/testing";

const fake = new FakePivot();
const pivot = new PivotClient({ ...fake.clientOptions(), retry: { baseDelayMs: 0, maxDelayMs: 0 } });

// Pivot creates the session, but the response is lost on the way back:
fake.inject({ method: "POST", path: "/v2/payments", fault: { kind: "network-after" } });
const { session } = await pivot.createPayment(input);   // still exactly one session
expect(fake.sessions.size).toBe(1);

fake.pay(session.id);                                    // or fake.expire(id) / fake.fail(id)
const event = await pivot.handleCallback(fake.callback("PAYMENT.PAID", session.id));
expect(event.kind === "payment" && event.state.outcome).toBe("paid");
```

Fault kinds:

| Fault | What happens |
| --- | --- |
| `{ kind: "network-before" }` | Connection fails before Pivot sees the request |
| `{ kind: "network-after" }` | Pivot processes the request, then the connection drops |
| `{ kind: "status", status, code?, retryAfter?, process? }` | Answer with an error status |
| `{ kind: "garbled" }` | Process, then answer 200 with a body that is not JSON |
| `{ kind: "hang", process? }` | Never answer, so the client's timeout fires |

Each rule takes an optional `method`, a `path` (a string or RegExp) and `times`. The fake also exposes `requests`, `sessions`, `refunds`, `revokeTokens()` and `setRefundStatus(id, status)`.

By default the fake rejects a second refund with an existing reference (409), as a careful API would. Pivot's docs do not promise that, so test your refund code with `new FakePivot({ uniqueRefundReferences: false })` as well: it must still never refund twice.

**Against the real sandbox**, `simulatePayment` completes a payment without a real customer. See Pivot's [payment simulation](https://pivot-payment.gitbook.io/pivot-docs/api-references/api-lists/payments/payment-simulation#cards) page for the card numbers and the values that trigger each outcome.

```ts
await pivot.simulatePayment({ paymentSessionId: session.id, chargeStatus: "SUCCESS" }); // or "EXPIRED"
```

## API reference

`PivotClient`. Every method takes an optional final `{ signal }`.

| Method | Returns |
| --- | --- |
| `createPayment(input)` | `{ session, recovered }` |
| `getPayment(id)` | `PaymentSession` |
| `findPaymentByClientReferenceId(ref)` | `PaymentSession \| null` |
| `listPayments({ page, perPage })` | `{ items, pagination }` |
| `getPaymentState(id)` | `PaymentState & { session }` |
| `syncPayment({ paymentSessionId?, clientReferenceId, current, amount, currency? })` | `{ session, plan }` |
| `reconcilePayments({ payments, apply, onAttention?, onNotFound?, concurrency?, timeBudgetMs?, signal? })` | `ReconcileReport` (never throws after validating its input) |
| `confirmPayment(id, { paymentMethod, paymentMethodOptions })` | `PaymentSession` (API mode) |
| `cancelPayment(id, reason)` | `PaymentSession` |
| `capturePayment(id, { releaseRemainingAmount, amount?, idempotencyKey? })` | `Capture`. `idempotencyKey` is required with `amount`. |
| `findChargesByClientReferenceId(ref)` | `Charge[]` |
| `simulatePayment({ paymentSessionId, chargeStatus, amount? })` | `boolean` (sandbox only) |
| `createRefund(input)` | `{ refund, recovered }`. `recovered` is true when a refund already existed for the reference and was returned instead of creating one. |
| `getRefund(id)`, `findRefundByClientReferenceId(ref)`, `listRefunds()` | `Refund`, `Refund \| null`, page |
| `syncRefund({ refundId?, clientReferenceId, current })` | `{ refund, plan }` |
| `reconcileRefunds({ refunds, apply, onAttention?, onNotFound?, concurrency?, timeBudgetMs?, signal? })` | `ReconcileReport` |
| `handleCallback({ headers, body })` | Verified callback with the re-fetched resource and its state |
| `verifyCallback({ headers, body })` | Verified callback (no API call) |

Standalone helpers:

- **State**: `paymentState`, `refundState`, `decidePaymentTransition`, `decideRefundTransition`, `planPaymentSync`, `planRefundSync`, `checkPaymentMatches`, `collectedAmount`, `assertPaymentOutcome`, `assertRefundOutcome`. The transition functions refuse any state outside the outcome lists (for example `"PAID"` instead of `"paid"`): a misspelt stored state would otherwise be read as a different state.
- **Money**: `toMinorUnits`, `fromMinorUnits`, `formatMinorUnits`, `parseMoney`, `moneyEquals`, `compareMoney`, `sumMoney`, `currencyDecimals`.
- **Callbacks**: `verifyCallbackApiKey`, `parseCallbackBody`.
- **Idempotency**: `deriveIdempotencyKey`, `randomIdempotencyKey`.

All of them are exported from the package root and documented in the type definitions.

## Scope

In scope:

- Payment sessions with `paymentType: "SINGLE"`, in REDIRECT or API mode, for QR, virtual account, e-wallet and card.
- Capture.
- Refunds.
- Callbacks.

**Raw card data is refused.** Card numbers, CVC, expiry and network-token fields make your server PCI DSS scope. Send only `encryptedCard` or `token`.

Not covered yet: recurring payments, payouts, sub-accounts and customer management. Add them here rather than in an app, so every project gets them.

## Development

```bash
npm install
```

```bash
npm run check          # typecheck + lint + unit tests with coverage (≥99% enforced) + build + functional tests
```

```bash
npm test               # unit tests only
```

```bash
npm run test:functional  # build, then functional tests against the built package
```

```bash
PIVOT_SANDBOX_MERCHANT_ID=... PIVOT_SANDBOX_MERCHANT_SECRET=... npm run test:sandbox
```

About the tests:

- The unit tests never touch the network.
- They cover each module's input space and edge cases, with property-based tests for money. They also cover every failure mode the transport can see:
  - drops before and after processing;
  - timeouts and hangs;
  - 401 refresh;
  - `Retry-After`;
  - garbled bodies;
  - aborts at each stage.
- Chaos tests drive random fault sequences against `FakePivot` and check the invariants: at most one session or refund per reference, `mayHaveSucceeded` is never `false` for something that happened, the client converges once faults stop, and the compare-and-set fulfils at most once. Set `CHAOS_RUNS` to run more cases.
- `test/review-*.test.ts` are regression tests from an independent review: each reproduces a bug that was found and fixed.
- Coverage below 99% on lines, statements, functions or branches fails the build. CI runs the checks on Node 22 and 24 (the test tooling needs 22.12 or later), and checks that Node 20 can build and load the package.
- **Functional tests** (`test/functional/`) use the package the way an app does. They import the built `dist/` by its public names, `pivot-adapter` and `pivot-adapter/testing`. They cover:
  - every `PivotClient` method;
  - every exported helper, constant and error class;
  - every `FakePivot` feature;
  - the integration recipe from this README, run end to end in a small in-memory app (`test/functional/app.ts`). That covers checkout, webhooks (repeated, stale, forged), fulfilment exactly once, reconciliation with every webhook lost, late payments, underpayment, outages, and refunds.

  A guard test reads the published type declarations and fails if any export, client method or `FakePivot` member has no functional test. Another test runs `npm pack`, installs the tarball into an empty project, and takes a payment from plain Node.
- The sandbox suite (`test/sandbox/`) runs the same API against the **real Pivot sandbox**: the session lifecycle, simulated success and expiry, sync, refunds, callbacks (re-fetched from the real API), API-mode confirm, reconciliation and error cases. It is skipped when the credentials are not set.

When you change behaviour, update this README in the same commit.
