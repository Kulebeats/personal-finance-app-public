/**
 * Barriers for the AH-05 real-DB tests that hold a lock on one connection and
 * wait for a request to queue behind it (Codex A9).
 *
 * They poll on the holder's own connection, which is idle while the request
 * waits, so a busy pool cannot leave the poll waiting for a connection while
 * the holder keeps its own. The holder is inside a transaction, which caches
 * pg_stat_activity until it ends, so each poll clears that snapshot first.
 */
import type { PoolClient } from "pg";

const BARRIER_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 25;
// The app's household lock (Drizzle quotes table names); the holders' raw SQL
// does not, so only the request under test can match.
const APP_HOUSEHOLD_LOCK = 'from "households" .*for update';

async function pollOnHolder(holder: PoolClient, sql: string, params: unknown[], failure: string): Promise<void> {
  const deadline = Date.now() + BARRIER_TIMEOUT_MS;
  for (;;) {
    await holder.query("SELECT pg_stat_clear_snapshot()");
    if ((await holder.query(sql, params)).rowCount) return;
    if (Date.now() > deadline) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** Resolves once the app's household-lock statement waits on a lock `holder` holds. */
export const waitUntilAppHouseholdLockWaitsOn = (holder: PoolClient, failure: string) => pollOnHolder(holder,
  `SELECT 1 FROM pg_stat_activity
    WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock' AND query ~* $1`,
  [APP_HOUSEHOLD_LOCK], failure);

/** Resolves once the backend `pid` waits on a lock `holder` holds. */
export const waitUntilBackendWaitsOn = (holder: PoolClient, pid: number, failure: string) => pollOnHolder(holder,
  "SELECT 1 WHERE pg_backend_pid() = ANY(pg_blocking_pids($1))", [pid], failure);
