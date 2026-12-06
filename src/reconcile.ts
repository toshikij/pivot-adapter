import { PivotValidationError } from "./errors.js";

/**
 * The loop behind PivotClient.reconcilePayments / reconcileRefunds: walks the
 * app's unsettled records with bounded concurrency, syncs each one against
 * Pivot, and hands every needed change to the app's compare-and-set. One
 * record failing never stops the others, and the loop never throws once it has
 * started: everything that happened is in the report.
 */

export type ReconcileStop =
  /** Every record was processed. */
  | "completed"
  /** The signal aborted; records already taken were finished, no new ones were taken. */
  | "aborted"
  /** timeBudgetMs ran out; records already taken were finished, no new ones were taken. */
  | "time_budget"
  /** Reading the next record from the source threw; see `sourceError`. */
  | "source_error";

export type ReconcileStage =
  /** Fetching from Pivot or planning failed (network, validation of the record, conflict). */
  | "sync"
  /** Your `apply` threw or did not return a boolean. The change was NOT confirmed. */
  | "apply"
  /** Your `onAttention` threw. */
  | "attention"
  /** Your `onNotFound` threw. */
  | "not_found";

export interface ReconcileFailure {
  /** The record's clientReferenceId, or "(invalid record)" when it has none. */
  clientReferenceId: string;
  stage: ReconcileStage;
  error: unknown;
}

export interface ReconcileReport {
  /** Records taken from the source. */
  checked: number;
  /** `apply` returned true: your row was updated. */
  changed: number;
  /** `apply` returned false: your row had changed meanwhile (another writer won the compare-and-set). */
  raced: number;
  /** Pivot's state needed no change to your row. */
  unchanged: number;
  /** Pivot has nothing for the reference. */
  notFound: number;
  /** Plans with needsAttention (also counted in changed / raced / unchanged). */
  needsAttention: number;
  failed: ReconcileFailure[];
  stopped: ReconcileStop;
  /** What the source threw, when stopped is "source_error". */
  sourceError: unknown;
}

export interface ReconcileControls {
  /** Records processed at the same time, 1-32. Default 4. */
  concurrency?: number | undefined;
  /** Stop taking new records after this many ms, so a run fits its schedule. Default: no limit. */
  timeBudgetMs?: number | undefined;
  /** Stop taking new records; in-flight Pivot calls are aborted too. */
  signal?: AbortSignal | undefined;
}

export interface ReconcileHooks<R, D> {
  /**
   * Write `plan.decision.next` with a compare-and-set on `record.current`, and
   * fulfil in the same transaction when `plan.shouldFulfil`. Return true if your
   * row was updated, false if it had changed meanwhile. Called only when the
   * plan changes the state.
   */
  apply: (record: R, sync: D) => Promise<boolean> | boolean;
  /** Called after `apply` (or instead, when nothing changes) for plans with needsAttention. Alert a human here. */
  onAttention?: ((record: R, sync: D) => Promise<void> | void) | undefined;
  /** Called when Pivot has nothing for the reference. */
  onNotFound?: ((record: R) => Promise<void> | void) | undefined;
}

export interface PlanLike {
  decision: { next: string };
  needsAttention: boolean;
}

type Source<R> = Iterable<R> | AsyncIterable<R>;

const MAX_CONCURRENCY = 32;
const MAX_TIME_BUDGET_MS = 86_400_000;

function invalid(field: string, message: string): never {
  throw new PivotValidationError(`Invalid input: ${field}: ${message}`, [{ field, message }]);
}

function isSource(value: unknown): value is Source<unknown> {
  return typeof value === "object" && value !== null && (Symbol.asyncIterator in value || Symbol.iterator in value);
}

function optionalFunction(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "function") invalid(field, "must be a function");
}

/** Validates everything before any record is read. */
export function validateReconcileInput(records: unknown, recordsField: string, hooks: unknown, controls: unknown): { concurrency: number; timeBudgetMs: number | undefined; signal: AbortSignal | undefined } {
  if (typeof hooks !== "object" || hooks === null) invalid("input", "must be an object");
  if (!isSource(records)) invalid(recordsField, "must be an array, iterable or async iterable");
  const h = hooks as Record<string, unknown>;
  if (typeof h.apply !== "function") invalid("apply", "must be a function");
  optionalFunction(h.onAttention, "onAttention");
  optionalFunction(h.onNotFound, "onNotFound");
  const c = controls as Record<string, unknown>;
  const concurrency = c.concurrency ?? 4;
  if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    invalid("concurrency", `must be an integer from 1 to ${MAX_CONCURRENCY}`);
  }
  const timeBudgetMs = c.timeBudgetMs;
  if (timeBudgetMs !== undefined && (typeof timeBudgetMs !== "number" || !Number.isInteger(timeBudgetMs) || timeBudgetMs < 1 || timeBudgetMs > MAX_TIME_BUDGET_MS)) {
    invalid("timeBudgetMs", `must be an integer from 1 to ${MAX_TIME_BUDGET_MS}`);
  }
  const signal = c.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal", "must be an AbortSignal");
  return { concurrency, timeBudgetMs, signal };
}

function referenceOf(record: unknown): string {
  if (typeof record === "object" && record !== null) {
    const ref = (record as { clientReferenceId?: unknown }).clientReferenceId;
    if (typeof ref === "string") return ref;
  }
  return "(invalid record)";
}

/** `sync` resolves to null when Pivot has nothing for the record's reference. */
export async function runReconciliation<R, D extends { plan: PlanLike }>(
  records: Source<R>,
  sync: (record: R, signal: AbortSignal | undefined) => Promise<D | null>,
  hooks: ReconcileHooks<R, D>,
  settings: { concurrency: number; timeBudgetMs: number | undefined; signal: AbortSignal | undefined },
  now: () => number,
): Promise<ReconcileReport> {
  const report: ReconcileReport = { checked: 0, changed: 0, raced: 0, unchanged: 0, notFound: 0, needsAttention: 0, failed: [], stopped: "completed", sourceError: undefined };
  const { signal } = settings;
  const deadline = settings.timeBudgetMs === undefined ? undefined : now() + settings.timeBudgetMs;
  const iterator: Iterator<R> | AsyncIterator<R> =
    Symbol.asyncIterator in records ? (records as AsyncIterable<R>)[Symbol.asyncIterator]() : (records as Iterable<R>)[Symbol.iterator]();
  const state: { exhausted: boolean; stop: Exclude<ReconcileStop, "completed"> | null } = { exhausted: false, stop: null };

  // Pulls are serialised: iterators (database cursors especially) must not be
  // asked for two records at once.
  let previousPull: Promise<unknown> = Promise.resolve();
  const pull = (): Promise<{ record: R } | null> => {
    const result = previousPull.then(async (): Promise<{ record: R } | null> => {
      if (state.exhausted || state.stop !== null) return null;
      if (signal?.aborted) {
        state.stop = "aborted";
        return null;
      }
      if (deadline !== undefined && now() >= deadline) {
        state.stop = "time_budget";
        return null;
      }
      try {
        const next = await iterator.next();
        if (next.done === true) {
          state.exhausted = true;
          return null;
        }
        report.checked += 1;
        return { record: next.value };
      } catch (error) {
        state.stop = "source_error";
        report.sourceError = error;
        return null;
      }
    });
    previousPull = result;
    return result;
  };

  const fail = (record: R, stage: ReconcileStage, error: unknown) => {
    report.failed.push({ clientReferenceId: referenceOf(record), stage, error });
  };

  const handle = async (record: R): Promise<void> => {
    let result: D | null;
    try {
      result = await sync(record, signal);
    } catch (error) {
      fail(record, "sync", error);
      return;
    }
    if (result === null) {
      report.notFound += 1;
      if (hooks.onNotFound) {
        try {
          await hooks.onNotFound(record);
        } catch (error) {
          fail(record, "not_found", error);
        }
      }
      return;
    }
    const plan = result.plan;
    if (plan.needsAttention) report.needsAttention += 1;
    if (plan.decision.next === (record as { current: string }).current) {
      report.unchanged += 1;
    } else {
      try {
        const applied: unknown = await hooks.apply(record, result);
        if (typeof applied !== "boolean") throw new TypeError("apply must return true (row updated) or false (row changed meanwhile)");
        if (applied) report.changed += 1;
        else report.raced += 1;
      } catch (error) {
        fail(record, "apply", error);
      }
    }
    if (plan.needsAttention && hooks.onAttention) {
      try {
        await hooks.onAttention(record, result);
      } catch (error) {
        fail(record, "attention", error);
      }
    }
  };

  const worker = async (): Promise<void> => {
    for (let next = await pull(); next !== null; next = await pull()) await handle(next.record);
  };
  await Promise.all(Array.from({ length: settings.concurrency }, worker));

  if (state.stop !== null) {
    report.stopped = state.stop;
    // Let the source release what it holds (a database cursor, a connection).
    try {
      await iterator.return?.();
    } catch {
      // Nothing useful to do; the run is over either way.
    }
  }
  return report;
}
