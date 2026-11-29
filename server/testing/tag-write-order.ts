/**
 * Test-only holder for real-DB lock-order races (Fable follow-up to Codex A12).
 *
 * A tag write (TagWriteRepository.writeCommand) locks the household FOR NO KEY
 * UPDATE, then member rows FOR UPDATE, the transaction FOR UPDATE and its
 * account FOR UPDATE. A reader that locks a member, transaction or account
 * row and only then share-locks the household deadlocks with it: the reader
 * waits on the household the tag write holds, and the tag write waits on the
 * row the reader holds.
 *
 * raceTagWriteOrder plays that tag write. It takes the household lock, starts
 * the reader, and waits until the reader's own locking select on "households"
 * queues behind it. Then it takes the rest of the tag write's locks in the
 * same order, each with NOWAIT. A refusal (55P03) shows that the reader held
 * that row while it waited on the household, which is the half of the cycle
 * that a real tag write would wait on. NOWAIT keeps the case off the deadlock
 * detector: nothing waits on the reader, so nothing can hang or abort it.
 * The holder then ends its transaction and the reader runs to completion.
 */
import type { Pool, PoolClient } from "pg";
import { appStatementWaitingOn } from "./app-lock-wait";

const CHECKOUT_TIMEOUT_MS = 10_000;
const LOCK_NOT_AVAILABLE = "55P03";

/** One pool client within CHECKOUT_TIMEOUT_MS; a late client is released when it arrives. */
export async function connectWithin(pool: Pool): Promise<PoolClient> {
  const pending = pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No pool client within ${CHECKOUT_TIMEOUT_MS} ms`)), CHECKOUT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([pending, timeout]);
  } catch (error) {
    void pending.then((client) => client.release(), () => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The rows a tag write locks after the household, in its order. */
export interface TagWriteRows {
  householdId: string;
  memberUserId: string;
  transactionId: string;
  accountId: string;
}

export interface TagWriteRace<T> {
  /** Whether the reader's locking select on "households" queued behind the holder. */
  readerWaited: boolean;
  /** The first tag-write row the reader already held while it waited, if any. */
  heldByReader: "household_members" | "transactions" | "accounts" | null;
  outcome: PromiseSettledResult<T>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error as { code: unknown };
  return typeof code === "string" ? code : undefined;
}

// Raw SQL leaves table names unquoted, so the barrier never matches the holder.
function tagWriteSteps(rows: TagWriteRows) {
  return [
    ["household_members", "SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
      [rows.householdId, rows.memberUserId]],
    ["transactions", "SELECT id FROM transactions WHERE id = $1 FOR UPDATE NOWAIT", [rows.transactionId]],
    ["accounts", "SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT", [rows.accountId]],
  ] as const;
}

async function firstHeldRow(holder: PoolClient, rows: TagWriteRows): Promise<TagWriteRace<unknown>["heldByReader"]> {
  for (const [table, sql, params] of tagWriteSteps(rows)) {
    try {
      await holder.query(sql, [...params]);
    } catch (error) {
      if (errorCode(error) !== LOCK_NOT_AVAILABLE) throw error;
      return table;
    }
  }
  return null;
}

export async function raceTagWriteOrder<T>(pool: Pool, rows: TagWriteRows, reader: () => Promise<T>): Promise<TagWriteRace<T>> {
  const holder = await connectWithin(pool);
  let pending: Promise<T> | undefined;
  let settled = false;
  let readerWaited = false;
  let heldByReader: TagWriteRace<T>["heldByReader"] = null;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR NO KEY UPDATE", [rows.householdId]);
    pending = reader();
    void pending.then(() => { settled = true; }, () => { settled = true; });
    readerWaited = (await appStatementWaitingOn(holder, { from: "households", isSettled: () => settled })) !== undefined;
    heldByReader = await firstHeldRow(holder, rows);
    await holder.query(heldByReader ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    if (pending) await Promise.allSettled([pending]);
  }
  const [outcome] = await Promise.allSettled([pending!]);
  return { readerWaited, heldByReader, outcome };
}
