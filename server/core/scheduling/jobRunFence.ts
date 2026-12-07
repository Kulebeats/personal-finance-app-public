import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq } from "drizzle-orm";
import { jobs } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";
import { RunSupersededError } from "./jobJournal";

/**
 * Financial write fencing for scheduled runs (OPS-013, R14.2).
 *
 * A run that lost its lock cannot be stopped, and the journal only rejects its
 * late close. The money it writes in between would still commit. The recurring
 * materialization therefore calls `assertJobRunCurrent` in its own transaction,
 * after the household and rule locks are held and before the first financial
 * mutation: the run's journal row is read `FOR KEY SHARE`, only a row still
 * `running` passes, and the lease is judged again once the row is held. A newer
 * run of the same period (startJobRun) takes the row `FOR UPDATE` before it
 * closes it, so it waits for writes already holding the fence, and every write
 * that reaches the fence afterwards is rejected before it changes anything.
 *
 * What this guarantees, and what it does not. A write admitted before the lease
 * was lost, or before the takeover took the row, can still finish while the
 * same-period takeover waits for it; the fence stops later writes, it does not
 * undo an admitted one. A run superseded by a newer run of the SAME period, or
 * one that lost its lease, commits no further fenced write. A later run of a
 * different period selects different journal rows, so this is not the durable
 * cross-period generation counter or late-commit guarantee of R14.2; that stays
 * open, and the occurrence idempotency of the write itself stays in force. Only
 * the recurring-materialization transaction is fenced. The goal reconciliation
 * after a committed occurrence (syncGoalsAfterCreate) runs in its own
 * transaction and is deliberately not fenced; making it recoverable after a
 * commit also stays open.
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
