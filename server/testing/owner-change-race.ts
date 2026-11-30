/**
 * Test-only holder for owner-change vs tag-writer lock-order races (R08d, R08e).
 *
 * A tag writer (TagWriteRepository.writeCommand) locks the household FOR NO
 * KEY UPDATE, then the actor's and the tags' members FOR UPDATE in id order,
 * then the transaction and its account FOR UPDATE. An owner change that only
 * key-shares the household, locks the actor's grant, the transaction and the
 * account, and only then share-locks the new owner's membership deadlocks with
 * it when the writer holds the new owner and waits on the actor.
 *
 * raceOwnerChangeTagWriter plays that writer: household FOR NO KEY UPDATE, then
 * the new owner's membership FOR UPDATE. It starts the request, records which
 * table the request's own locking select (Drizzle's quoted SQL) waits on, then
 * takes the actor's membership, the transaction and the account with NOWAIT.
 * A refusal (55P03) proves the request already held that row. NOWAIT keeps the
 * case off the deadlock detector: nothing waits on the request, so the holder
 * ends and the request completes either way.
 */
import type { Pool, PoolClient } from "pg";
import { connectWithin } from "./tag-write-order";

const LOCK_NOT_AVAILABLE = "55P03";
const WAIT_MS = 5_000;
const POLL_MS = 25;
// The holder's raw SQL is unquoted, so this never matches the holder itself.
const APP_WAIT = /^\s*select\b[\s\S]*?\bfrom\s+"(households|household_members|transactions|accounts)"[\s\S]*\bfor\s+(update|no key update|share|key share)\s*$/i;

export type OwnerChangeHeldRow = "household_members" | "transactions" | "accounts";

export interface OwnerChangeRows {
  householdId: string;
  actorUserId: string;
  newOwnerUserId: string;
  transactionId: string;
  accountId: string;
}

export interface OwnerChangeRace<T> {
  /** The table the request's own locking select waited on behind the holder, if it queued. */
  waitedOn: string | undefined;
  /** The first tag-writer row, after the new owner, that the request already held. */
  heldByRequest: OwnerChangeHeldRow | null;
  response: T;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error as { code: unknown };
  return typeof code === "string" ? code : undefined;
}

async function requestWaitTable(holder: PoolClient, isSettled: () => boolean): Promise<string | undefined> {
  const deadline = Date.now() + WAIT_MS;
  while (!isSettled() && Date.now() < deadline) {
    await holder.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await holder.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity
        WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'`);
    for (const row of rows) {
      const match = APP_WAIT.exec(row.query);
      if (match) return match[1].toLowerCase();
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return undefined;
}

async function firstHeldByRequest(holder: PoolClient, rows: OwnerChangeRows): Promise<OwnerChangeHeldRow | null> {
  const steps: [OwnerChangeHeldRow, string, string[]][] = [
    ["household_members", "SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
      [rows.householdId, rows.actorUserId]],
    ["transactions", "SELECT id FROM transactions WHERE id = $1 FOR UPDATE NOWAIT", [rows.transactionId]],
    ["accounts", "SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT", [rows.accountId]],
  ];
  for (const [table, sql, params] of steps) {
    try {
      await holder.query(sql, params);
    } catch (error) {
      if (errorCode(error) !== LOCK_NOT_AVAILABLE) throw error;
      return table;
    }
  }
  return null;
}

export async function raceOwnerChangeTagWriter<T>(
  pool: Pool, rows: OwnerChangeRows, send: () => Promise<T>,
): Promise<OwnerChangeRace<T>> {
  const holder = await connectWithin(pool);
  let pending: Promise<T> | undefined;
  let settled = false;
  let waitedOn: string | undefined;
  let heldByRequest: OwnerChangeHeldRow | null = null;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR NO KEY UPDATE", [rows.householdId]);
    await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE",
      [rows.householdId, rows.newOwnerUserId]);
    pending = send();
    void pending.then(() => { settled = true; }, () => { settled = true; });
    waitedOn = await requestWaitTable(holder, () => settled);
    heldByRequest = await firstHeldByRequest(holder, rows);
    await holder.query(heldByRequest ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    if (pending) await Promise.allSettled([pending]);
  }
  return { waitedOn, heldByRequest, response: await pending! };
}
