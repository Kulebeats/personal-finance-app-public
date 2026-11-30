/**
 * R08d (Codex G2 follow-up): a bulk owner change to another member
 * (PUT /api/transactions/bulk-owner) must queue on the household before it
 * holds a member row a tag writer locks after it. REAL DB, REAL HTTP.
 *
 * The tag writer (TagWriteRepository.writeCommand) locks the household FOR NO
 * KEY UPDATE, then the actor's and the tags' members FOR UPDATE in id order,
 * then the transaction and its account FOR UPDATE. Before the fix the owner
 * batch (services/transaction/owner.ts) key-shared the household, which NO KEY
 * UPDATE does not conflict with, then share-locked the actor's grant, locked
 * the transactions and accounts FOR UPDATE, and only then share-locked the new
 * owner's membership. When the new owner's id sorts first, the writer holds the
 * new owner and waits on the actor while the batch holds the actor and waits on
 * the new owner: a deadlock.
 *
 * The holder plays that writer: household FOR NO KEY UPDATE, then the new
 * owner's membership FOR UPDATE. It starts the batch, waits until the batch's
 * own locking statement queues behind it, records which table that statement
 * reads, then takes the actor's membership, the transaction and the account
 * with NOWAIT. A refusal (55P03) proves the batch already held that row. NOWAIT
 * keeps the case off the deadlock detector: the holder ends and the batch
 * completes either way.
 */
import { and, eq, or, inArray } from "drizzle-orm";
import request from "supertest";
import type { PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, outboxEvents, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { connectWithin } from "../../../testing/tag-write-order";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const LOCK_NOT_AVAILABLE = "55P03";
const WAIT_MS = 5_000;
const POLL_MS = 25;
// The app's own locking statement, as Drizzle emits it (quoted names). The
// holder's raw SQL is unquoted, so this never matches the holder itself.
const APP_WAIT = /^\s*select\b[\s\S]*?\bfrom\s+"(households|household_members|transactions|accounts)"[\s\S]*\bfor\s+(update|no key update|share|key share)\s*$/i;

type HeldRow = "household_members" | "transactions" | "accounts";

const actorId = () => actors.get("member")!.id;
const newOwnerId = () => actors.get("admin")!.id;

function putBulkOwner() {
  return request(app).put("/api/transactions/bulk-owner").set("Cookie", actors.get("member")!.cookie)
    .send({ transactionIds: [ids.sharedTx], ownerUserId: newOwnerId() });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error as { code: unknown };
  return typeof code === "string" ? code : undefined;
}

/** The table the batch's own locking statement waits on behind the holder, if it queues. */
async function batchWaitTable(holder: PoolClient, isSettled: () => boolean): Promise<string | undefined> {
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

/** The first tag-writer row, after the new owner, that the batch already held. */
async function firstHeldByBatch(holder: PoolClient): Promise<HeldRow | null> {
  const steps: [HeldRow, string, string[]][] = [
    ["household_members", "SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT", [a, actorId()]],
    ["transactions", "SELECT id FROM transactions WHERE id = $1 FOR UPDATE NOWAIT", [ids.sharedTx]],
    ["accounts", "SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT", [ids.sharedAccount]],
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

async function raceTagWriter() {
  const holder = await connectWithin(pool);
  let pending: Promise<request.Response> | undefined;
  let settled = false;
  let waitedOn: string | undefined;
  let heldByBatch: HeldRow | null = null;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR NO KEY UPDATE", [a]);
    await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE", [a, newOwnerId()]);
    pending = putBulkOwner().then((response) => response);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    waitedOn = await batchWaitTable(holder, () => settled);
    heldByBatch = await firstHeldByBatch(holder);
    await holder.query(heldByBatch ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    if (pending) await Promise.allSettled([pending]);
  }
  return { waitedOn, heldByBatch, response: await pending! };
}

const auditScope = () => or(eq(auditLogs.householdId, a), inArray(auditLogs.userId, Array.from(actors.values(), ({ id }) => id)));

describe("R08d: a bulk owner change locks the household before any member, transaction or account row", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await db.delete(auditLogs).where(auditScope());
    await reset();
  });
  afterEach(async () => {
    await db.delete(outboxEvents).where(or(eq(outboxEvents.householdId, a), eq(outboxEvents.aggregateId, ids.sharedTx)));
    await db.delete(auditLogs).where(auditScope());
  });
  afterAll(stop);

  it("queues on the household holding none of the tag writer's rows, then saves once with its audit row", async () => {
    const { waitedOn, heldByBatch, response } = await raceTagWriter();

    expect(waitedOn).toBe("households");
    expect(heldByBatch).toBeNull();
    // Once the writer ends, the batch still saves the new owner once, with its UPDATE audit row.
    expect(response.status).toBe(200);
    const [saved] = await db.select().from(transactions).where(eq(transactions.id, ids.sharedTx));
    expect(saved.ownerUserId).toBe(newOwnerId());
    const audits = await db.select().from(auditLogs)
      .where(and(auditScope(), eq(auditLogs.action, "UPDATE"), eq(auditLogs.entityType, "transaction")));
    expect(audits.map((row) => row.entityId)).toEqual([ids.sharedTx]);
  });
});
