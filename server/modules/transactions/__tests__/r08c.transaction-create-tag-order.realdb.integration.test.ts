/**
 * R08c (Codex G1 on #78): an ordinary transaction create for another member
 * (POST /api/transactions with ownerUserId) must queue on the household before
 * it holds a member row a tag writer locks after it — REAL DB, REAL HTTP.
 *
 * The tag writer (TagWriteRepository.writeCommand) locks the household FOR NO
 * KEY UPDATE, then the actor's and the tags' members FOR UPDATE in id order.
 * Before the fix the create key-shared the household, which NO KEY UPDATE does
 * not conflict with, then locked the actor's membership FOR SHARE and later the
 * selected owner's (prepareTransactionCreate). When the owner's id sorts first,
 * the writer holds the owner and waits on the actor while the create holds the
 * actor and waits on the owner: a deadlock.
 *
 * The holder plays that writer: household FOR NO KEY UPDATE, then the owner's
 * membership FOR UPDATE. It starts the create, waits until the create's own
 * statement queues behind it, then takes the actor's membership with NOWAIT. A
 * refusal (55P03) proves the create already held it. NOWAIT keeps the case off
 * the deadlock detector: the holder ends and the create completes either way.
 */
import { and, eq, or, inArray } from "drizzle-orm";
import request from "supertest";
import type { PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, outboxEvents, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const LOCK_NOT_AVAILABLE = "55P03";
const WAIT_MS = 5_000;
const POLL_MS = 25;
// The app's own statement, as Drizzle emits it (quoted names): before the fix the
// selected owner's membership share lock, after it the household lock. The holder's
// raw SQL is unquoted.
const APP_WAIT = /^\s*select\b[\s\S]*\bfrom\s+"(households|household_members)"[\s\S]*\bfor\s+(update|no key update|share|key share)\s*$/i;

function postCreateForOwner() {
  return request(app).post("/api/transactions").set("Cookie", actors.get("member")!.cookie).send({
    accountId: ids.sharedAccount,
    type: "expense",
    name: "Synthetic owner groceries",
    date: "2026-08-31",
    amount: { amount: "12.35", currency: "ZMW" },
    ownerUserId: actors.get("owner")!.id,
  });
}

/** Whether the create's own statement came to wait on the holder. */
async function createWaitsOnHolder(holder: PoolClient, isSettled: () => boolean): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (!isSettled() && Date.now() < deadline) {
    await holder.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await holder.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity
        WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'`);
    if (rows.some((row) => APP_WAIT.test(row.query))) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return false;
}

/** Whether the create already held the actor's membership when it queued. */
async function actorMembershipHeld(holder: PoolClient): Promise<boolean> {
  try {
    await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
      [a, actors.get("member")!.id]);
    return false;
  } catch (error) {
    if ((error as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw error;
    return true;
  }
}

async function raceTagWriter() {
  const holder = await pool.connect();
  let pending: Promise<request.Response> | undefined;
  let settled = false;
  let createWaited = false;
  let heldByCreate = false;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR NO KEY UPDATE", [a]);
    await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE",
      [a, actors.get("owner")!.id]);
    pending = postCreateForOwner().then((response) => response);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    createWaited = await createWaitsOnHolder(holder, () => settled);
    heldByCreate = await actorMembershipHeld(holder);
    await holder.query(heldByCreate ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    if (pending) await Promise.allSettled([pending]);
  }
  return { createWaited, heldByCreate, response: await pending! };
}

const auditScope = () => or(eq(auditLogs.householdId, a), inArray(auditLogs.userId, Array.from(actors.values(), ({ id }) => id)));

describe("R08c: a create for another member locks the household before any member row", () => {
  beforeAll(start, 30_000);
  beforeEach(resetAccountsAndMembership);
  afterEach(async () => {
    const ledger = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.householdId, a));
    await db.delete(outboxEvents).where(or(eq(outboxEvents.householdId, a),
      ledger.length ? inArray(outboxEvents.aggregateId, ledger.map((row) => row.id)) : undefined));
    await db.delete(transactions).where(eq(transactions.householdId, a));
    await db.delete(auditLogs).where(auditScope());
  });
  afterAll(stop);

  it("queues on the household before it holds the actor's membership", async () => {
    const { createWaited, heldByCreate, response } = await raceTagWriter();

    expect(createWaited).toBe(true);
    expect(heldByCreate).toBe(false);
    // Once the writer ends, the create still posts once, owned by the selected member, with its audit row.
    expect(response.status).toBe(201);
    const ledger = await db.select().from(transactions).where(eq(transactions.householdId, a));
    expect(ledger).toEqual([expect.objectContaining({ amount: "12.35", ownerUserId: actors.get("owner")!.id })]);
    const audits = await db.select().from(auditLogs)
      .where(and(auditScope(), eq(auditLogs.action, "CREATE"), eq(auditLogs.entityType, "transaction")));
    expect(audits.map((row) => row.entityId)).toEqual([ledger[0].id]);
  });
});
