/**
 * Test-only barrier for real-DB race tests (Codex A9): wait until the app's
 * own locking statement queues behind a lock a test holder holds, not merely
 * until some backend does.
 *
 * - It names the statement as a locking select on its main table, as Drizzle
 *   emits it: `select ... from "accounts" where ... for share` (or `for
 *   update`; the mode depends on the caller). The main table is the first
 *   quoted `from`; visibility predicates add other tables in subqueries after
 *   it. Plain selects never wait on a row lock. A holder's raw SQL does not
 *   quote table names, so only the request under test can match. A statement
 *   cut short in pg_stat_activity keeps its start and main table, and is
 *   matched on those.
 * - A statement that does not match keeps the barrier waiting until its
 *   timeout, so a wrong name fails the test instead of passing it.
 * - It polls on the holder's own connection, which is idle while the request
 *   waits, so a busy pool cannot leave the poll waiting for a connection while
 *   the holder keeps its own. For a wait chain, `blockedBy` names another
 *   blocker (a request already waiting on the holder) and the holder still
 *   polls.
 * - The holder is inside a transaction, which caches pg_stat_activity until it
 *   ends, so each poll clears that snapshot first.
 */
import type { PoolClient } from "pg";

const DEFAULT_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 25;
const SELECT_START = /^\s*select\b/i;
const MAIN_TABLE = /\bfrom\s+"([a-z_][a-z0-9_]*)"/i;
const LOCK_CLAUSE = /\bfor\s+(update|no key update|share|key share)(\s+of\s+[^;]+?)?(\s+(nowait|skip locked))?\s*;?\s*$/i;
/**
 * pg_stat_activity.query keeps only track_activity_query_size − 1 bytes of a
 * statement (1023 by default, as in CI). A select of every column plus
 * visibility subqueries runs past that and loses its trailing lock clause,
 * while its start and main table survive. At or past this length the lock
 * clause is not required; the Lock wait on the holder still is.
 */
const CUT_QUERY_BYTES = 1_000;

export interface AppLockWaitOptions {
  /** The waiting locking select's main table: its first quoted `from`. */
  from: string;
  /** The backend the statement waits on; the polling holder's own by default. */
  blockedBy?: number;
  timeoutMs?: number;
  /** Stop polling, with a false result, once this turns true (the request settled). */
  isSettled?: () => boolean;
}

/**
 * Whether `query`, as pg_stat_activity shows it, is a locking select whose
 * main table is `from`. A cut statement counts if its start and main table
 * match; see CUT_QUERY_BYTES.
 */
export function isAppLockStatement(query: string, from: string): boolean {
  if (!SELECT_START.test(query) || MAIN_TABLE.exec(query)?.[1] !== from) return false;
  return Buffer.byteLength(query) >= CUT_QUERY_BYTES || LOCK_CLAUSE.test(query);
}

/**
 * Resolves the pid of the app's locking select on `from` once it waits on a
 * lock held by `blockedBy` (by default the polling `holder`), or undefined at
 * the timeout or once `isSettled` turns true.
 */
export async function appStatementWaitingOn(holder: PoolClient, options: AppLockWaitOptions): Promise<number | undefined> {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  while (!options.isSettled?.() && Date.now() < deadline) {
    await holder.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await holder.query<{ pid: number; query: string }>(
      `SELECT pid, query FROM pg_stat_activity
        WHERE COALESCE($1::int, pg_backend_pid()) = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'`,
      [options.blockedBy ?? null],
    );
    const waiter = rows.find((row) => isAppLockStatement(row.query, options.from));
    if (waiter) return waiter.pid;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return undefined;
}

/** Whether the app's locking select on `from` came to wait on the holder; see appStatementWaitingOn. */
export async function appStatementWaitsOn(holder: PoolClient, options: AppLockWaitOptions): Promise<boolean> {
  return (await appStatementWaitingOn(holder, options)) !== undefined;
}
