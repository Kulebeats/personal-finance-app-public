/**
 * R08 follow-up: an ordinary transaction create (POST /api/transactions,
 * TransactionRepository.createWithTx) must queue on the household before it
 * holds the rows a household FOR UPDATE writer locks after it — REAL DB,
 * REAL HTTP.
 *
 * Member removal, role change, ownership transfer and leaving lock the
 * household FOR UPDATE, then every member row FOR UPDATE
 * (ownership.service.ts lockHousehold), and removal and leaving also lock
 * the departing member's private accounts. Before the fix the create locked
 * the actor's membership FOR SHARE (lockTransactionCreateGrant) and the
 * destination account FOR UPDATE, and only reached the household through
 * the foreign-key KEY SHARE of its insert into "transactions". Against such
 * a writer that is a deadlock: the create waits on the household, the
 * writer waits on the member row.
 *
 * The holder plays that writer. It takes the household FOR UPDATE, starts
 * the create, waits until the create's own statement queues behind it, then
 * takes every member row and the account with NOWAIT. A refusal (55P03)
 * proves the create already held that row while it waited on the household.
 * NOWAIT keeps the case off the deadlock detector: the holder ends and the
 * create completes either way.
 */
import { and, eq, or, inArray } from "drizzle-orm";
import request from "supertest";
import type { PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLogs, outboxEvents, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const LOCK_NOT_AVAILABLE = "55P03";
const WAIT_MS = 5_000;
const POLL_MS = 25;
// The app's own statement, as Drizzle emits it (quoted names): before the fix the insert's
// foreign-key wait, after it the household lock. The holder's raw SQL is unquoted.
const APP_WAIT = /^\s*(insert\s+into\s+"transactions"|select\b[\s\S]*\bfrom\s+"households"[\s\S]*\bfor\s+(update|no key update|share|key share)\s*$)/i;

type HeldRow = "household_members" | "accounts" | null;

function postCreate() {
  return request(app).post("/api/transactions").set("Cookie", actors.get("member")!.cookie).send({
    accountId: ids.sharedAccount,
    type: "expense",
    name: "Synthetic order groceries",
    date: "2026-08-31",
    amount: { amount: "12.35", currency: "ZMW" },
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

/** The first row, in the membership writer's order, that the create already held. */
async function firstHeldRow(holder: PoolClient): Promise<HeldRow> {
  const steps = [
    ["household_members", "SELECT user_id FROM household_members WHERE household_id = $1 ORDER BY user_id FOR UPDATE NOWAIT", [a]],
    ["accounts", "SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT", [ids.sharedAccount]],
  ] as const;
  for (const [table, sql, params] of steps) {
    try {
      await holder.query(sql, [...params]);
    } catch (error) {
      if ((error as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw error;
      return table;
    }
  }
  return null;
}

async function raceMembershipWriter() {
  const holder = await pool.connect();
  let pending: Promise<request.Response> | undefined;
  let settled = false;
  let createWaited = false;
  let heldByCreate: HeldRow = null;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR UPDATE", [a]);
    pending = postCreate().then((response) => response);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    createWaited = await createWaitsOnHolder(holder, () => settled);
    heldByCreate = await firstHeldRow(holder);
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

describe("R08 follow-up: an ordinary transaction create locks the household before its member and account rows", () => {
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

  it("queues on the household before it holds the member or the destination account", async () => {
    const { createWaited, heldByCreate, response } = await raceMembershipWriter();

    expect(createWaited).toBe(true);
    expect(heldByCreate).toBeNull();
    // Once the writer ends, the create still posts once, with its audit row.
    expect(response.status).toBe(201);
    const ledger = await db.select().from(transactions).where(eq(transactions.householdId, a));
    expect(ledger).toEqual([expect.objectContaining({ amount: "12.35", accountId: ids.sharedAccount, postingMode: "posted" })]);
    const [account] = await db.select().from(accounts).where(eq(accounts.id, ids.sharedAccount));
    expect(account.balance).toBe("976.54");
    const audits = await db.select().from(auditLogs)
      .where(and(auditScope(), eq(auditLogs.action, "CREATE"), eq(auditLogs.entityType, "transaction")));
    expect(audits.map((row) => row.entityId)).toEqual([ledger[0].id]);
  });
});
