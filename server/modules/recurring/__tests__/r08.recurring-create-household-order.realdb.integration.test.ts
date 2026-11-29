/**
 * R08 (Codex Astra, board 2026-11-29T11:16:46Z): signed recurring creation
 * (POST /api/recurring/transaction, RecurringCreationService
 * .createRecurringFromTransaction) must take the household lock before any
 * row that a household-first writer locks after it — REAL DB, REAL HTTP.
 *
 * A tag write (TagWriteRepository.writeCommand) locks the household FOR NO
 * KEY UPDATE, then member rows FOR UPDATE, then a transaction and its account
 * FOR UPDATE. Member removal and ownership transfer take the household first
 * too. Before the fix the create locked the actor's membership FOR SHARE
 * (lockTransactionCreateGrant) and the destination account FOR UPDATE
 * (lockAccountForBalanceMutation), and only then share-locked the household
 * for its denomination read. Against such a writer that is a deadlock: the
 * create waits on the household, the writer waits on the member or account.
 *
 * The holder below plays that writer (the pattern of S2's tag-write-order
 * helper, kept local here). It takes the household FOR NO KEY UPDATE, starts
 * the create, waits until the create's own locking select on "households"
 * queues behind it, then takes the member and account rows with NOWAIT. A
 * refusal (55P03) proves the create already held that row while it waited on
 * the household. NOWAIT keeps the case off the deadlock detector, so nothing
 * hangs: the holder ends and the create completes either way.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import request from "supertest";
import type { PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLogs, outboxEvents, recurringTransactions, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const LOCK_NOT_AVAILABLE = "55P03";
const WAIT_MS = 5_000;
const POLL_MS = 25;
// Drizzle quotes table names and ends a locking select with its lock clause;
// the holder's raw SQL does not quote them, so only the app's statement matches.
const APP_HOUSEHOLD_LOCK = /^\s*select\b[\s\S]*\bfrom\s+"households"[\s\S]*\bfor\s+(update|no key update|share|key share)\s*$/i;

type HeldRow = "household_members" | "accounts" | null;

function postCreate() {
  const member = actors.get("member")!;
  return request(app).post("/api/recurring/transaction").set("Cookie", member.cookie).send({
    accountId: ids.sharedAccount,
    type: "expense",
    name: "Synthetic order fare",
    date: "2026-08-31",
    amount: { amount: "12.35", currency: "ZMW" },
    idempotencyKey: randomUUID(),
    recurring: { frequency: "monthly", startDate: "2026-08-31" },
  });
}

/** Whether the app's locking select on "households" came to wait on the holder. */
async function appWaitsOnHousehold(holder: PoolClient, isSettled: () => boolean): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (!isSettled() && Date.now() < deadline) {
    await holder.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await holder.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity
        WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'`);
    if (rows.some((row) => APP_HOUSEHOLD_LOCK.test(row.query))) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return false;
}

/** The first row, in the household-first writer's order, that the create already held. */
async function firstHeldRow(holder: PoolClient): Promise<HeldRow> {
  const steps = [
    ["household_members", "SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
      [a, actors.get("member")!.id]],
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

async function raceHouseholdFirstWriter() {
  const holder = await pool.connect();
  let pending: Promise<request.Response> | undefined;
  let settled = false;
  let createWaited = false;
  let heldByCreate: HeldRow = null;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR NO KEY UPDATE", [a]);
    pending = postCreate().then((response) => response);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    createWaited = await appWaitsOnHousehold(holder, () => settled);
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

describe("R08 signed recurring creation locks the household before its member and account rows", () => {
  beforeAll(start, 30_000);
  beforeEach(resetAccountsAndMembership);
  afterEach(async () => {
    const ledger = await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.householdId, a));
    const rules = await db.select({ id: recurringTransactions.id }).from(recurringTransactions)
      .where(eq(recurringTransactions.householdId, a));
    const aggregateIds = [...ledger, ...rules].map((row) => row.id);
    await db.delete(outboxEvents).where(or(eq(outboxEvents.householdId, a),
      aggregateIds.length ? inArray(outboxEvents.aggregateId, aggregateIds) : undefined));
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
    await db.delete(transactions).where(eq(transactions.householdId, a));
    await db.delete(auditLogs).where(auditScope());
  });
  afterAll(stop);

  it("queues on the household before it holds the member or the destination account", async () => {
    const { createWaited, heldByCreate, response } = await raceHouseholdFirstWriter();

    expect(createWaited).toBe(true);
    expect(heldByCreate).toBeNull();
    // Once the writer ends, the create still posts once, with its rule and both audit rows.
    expect(response.status).toBe(201);
    const { transaction, recurringRule } = response.body.data as { transaction: { id: string }; recurringRule: { id: string } };
    expect(await db.select().from(transactions).where(eq(transactions.householdId, a))).toEqual([
      expect.objectContaining({ id: transaction.id, recurringTransactionId: recurringRule.id, amount: "12.35", postingMode: "posted" }),
    ]);
    const [account] = await db.select().from(accounts).where(eq(accounts.id, ids.sharedAccount));
    expect(account.balance).toBe("976.54");
    const audits = await db.select().from(auditLogs).where(and(auditScope(), eq(auditLogs.action, "CREATE")));
    expect(audits.map((row) => row.entityType).sort()).toEqual(["recurring_rule", "transaction"]);
  });
});
