import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq } from "drizzle-orm";
import { jobs } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";
import { RunSupersededError } from "./jobJournal";

/**
 * Financial write fencing for scheduled runs (OPS-013, R14.2).
 *
 * A run that lost its lock cannot be stopped, and the journal only rejects its
 * late close. Recurring materialization, SIP pending-occurrence writes, T-bill
 * maturity marking, daily snapshots, budget rollover, goal status recalculation,
 * receipt matching and the exchange-rate refresh call `assertJobRunCurrent` in their own transactions
 * after taking their domain locks and before writing. Only a running journal
 * row passes the `FOR KEY SHARE` read. The assertion checks the lease again
 * after acquiring the row lock. The job's next run, of the same period or
 * another (startJobRun), acquires `FOR UPDATE` before closing that row, waiting
 * for writes already holding the fence. The assertion rejects writes that arrive after closure.
 *
 * What this guarantees, and what it does not. A write admitted before the lease
 * was lost, or before the takeover took the row, can still finish while the
 * takeover waits for it; the fence stops later writes, it does not undo an
 * admitted one. A run superseded by a newer run of its job, whatever the period,
 * or one that lost its lease, commits no further fenced write. The run row is
 * the generation of R14.2: a job has one running row, and only its run may
 * write. Writes that do not call the assertion are not covered, and the
 * occurrence idempotency of the write itself stays in force.
 * The goal reconciliation after a committed recurring occurrence
 * (syncGoalsAfterCreate) stays unfenced by the owner's decision of 9 Dec 2026:
 * it recomputes from committed data, so a late one cannot book anything.
 *
 * The run's identity travels in an AsyncLocalStorage scope, so the many
 * callers between the job and the write are not changed. Outside a scheduled
 * run (an HTTP request, a signed member action) there is no scope and the
 * assertion does nothing.
 */
export interface JobRunFenceScope {
  readonly runId: string;
  /** The run's advisory lease: lost means exclusivity is no longer guaranteed. */
  readonly isLeaseLost: () => boolean;
}

const scope = new AsyncLocalStorage<JobRunFenceScope>();

/** Run `work` with `fence` as the current scheduled run. */
export function runUnderFence<T>(fence: JobRunFenceScope, work: () => Promise<T>): Promise<T> {
  return scope.run(fence, work);
}

/**
 * Reject the write when the current scheduled run was superseded or lost its
 * lease. Call it first in the write's transaction, before any financial row
 * changes; the rejection rolls the transaction back.
 */
export async function assertJobRunCurrent(tx: TransactionType): Promise<void> {
  const fence = scope.getStore();
  if (!fence) return;
  if (fence.isLeaseLost()) throw new RunSupersededError(fence.runId);
  const current = await tx.select({ id: jobs.id }).from(jobs)
    .where(and(eq(jobs.id, fence.runId), eq(jobs.status, "running")))
    .for("key share");
  if (current.length === 0) throw new RunSupersededError(fence.runId);
  // The lease can be lost while the row is being locked; judge it once the row is held.
  if (fence.isLeaseLost()) throw new RunSupersededError(fence.runId);
}

/** Whether an error is a fenced-out run, which a job loop must not swallow as one item's failure. */
export function isRunFenced(error: unknown): error is RunSupersededError {
  return error instanceof RunSupersededError;
}
