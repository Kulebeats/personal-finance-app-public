/**
 * FIN-06 / R10.1: storage rules for linking a refund to its original expense.
 * The database itself refuses cross-household, self and second links, and every
 * committed link change advances the aggregate export revision (0066), because
 * it changes which rows contribute to a Budget Comparison CSV.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  accounts, auditLogs, householdMembers, households, securityAuditLogs, transactions, users,
} from "@shared/schema";
import { db, pool } from "../../../db";
import { a, b, actors, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { eraseAccount } from "../../settings/settings.account-deletion.service";

const expense = randomUUID(), otherExpense = randomUUID(), refund = randomUUID();
const foreignExpense = randomUUID(), foreignRefund = randomUUID();

const link = (refundId: string, originalId: string, householdId = a, client: Pick<PoolClient, "query"> = pool) => client.query(
  `INSERT INTO public.transaction_refund_links (refund_transaction_id, original_transaction_id, household_id, linked_by)
   VALUES ($1, $2, $3, $4)`, [refundId, originalId, householdId, actors.get("owner")!.id]);

async function linksOf(householdId: string) {
  const { rows } = await pool.query<{ refund: string; original: string }>(
    `SELECT refund_transaction_id AS refund, original_transaction_id AS original
     FROM public.transaction_refund_links WHERE household_id = $1 ORDER BY refund_transaction_id`, [householdId]);
  return rows;
}

async function revision(householdId: string) {
  const { rows } = await pool.query<{ revision: string }>(
    "SELECT public.read_report_export_visibility_revision($1::uuid, false)::text AS revision", [householdId]);
  return BigInt(rows[0].revision);
}

async function seedTransactions() {
  const owner = actors.get("owner")!.id;
  await db.insert(transactions).values([
    { id: expense, householdId: a, accountId: ids.sharedAccount, ownerUserId: owner, date: "2026-09-10",
      name: "Synthetic original expense", amount: "100.00", currency: "ZMW", type: "expense" },
    { id: otherExpense, householdId: a, accountId: ids.sharedAccount, ownerUserId: owner, date: "2026-09-11",
      name: "Synthetic other expense", amount: "40.00", currency: "ZMW", type: "expense" },
    { id: refund, householdId: a, accountId: ids.sharedAccount, ownerUserId: owner, date: "2026-10-05",
      name: "Synthetic refund", amount: "25.00", currency: "ZMW", type: "income" },
    { id: foreignExpense, householdId: b, accountId: ids.foreignAccount, ownerUserId: actors.get("outsider")!.id,
      date: "2026-09-10", name: "Synthetic foreign expense", amount: "100.00", currency: "ZMW", type: "expense" },
    { id: foreignRefund, householdId: b, accountId: ids.foreignAccount, ownerUserId: actors.get("outsider")!.id,
      date: "2026-10-05", name: "Synthetic foreign refund", amount: "25.00", currency: "ZMW", type: "income" },
  ]);
}

describe("FIN-06 refund link storage", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => { await resetAccountsAndMembership(); await seedTransactions(); });
  afterAll(stop);

  it("refuses a self link, a second original and any cross-household pair", async () => {
    await expect(link(expense, expense)).rejects.toMatchObject({ code: "23514" });
    await expect(link(refund, foreignExpense, a)).rejects.toMatchObject({ code: "23503" });
    await expect(link(refund, foreignExpense, b)).rejects.toMatchObject({ code: "23503" });
    expect(await linksOf(a)).toEqual([]);

    await link(refund, expense);
    await expect(link(refund, otherExpense)).rejects.toMatchObject({ code: "23505" });
    expect(await linksOf(a)).toEqual([{ refund, original: expense }]);
    expect(await linksOf(b)).toEqual([]);
  });

  it("advances only this household's export revision, once per committed link, move and unlink", async () => {
    const before = await revision(a), neighbour = await revision(b);
    const byRefund = "WHERE refund_transaction_id = $1";

    await link(refund, expense);
    expect(await revision(a)).toBe(before + 1n);
    await pool.query(`UPDATE public.transaction_refund_links SET original_transaction_id = $2 ${byRefund}`, [refund, otherExpense]);
    expect(await revision(a)).toBe(before + 2n);
    // Who linked it does not decide which rows a report includes.
    await pool.query(`UPDATE public.transaction_refund_links SET linked_by = NULL ${byRefund}`, [refund]);
    expect(await revision(a)).toBe(before + 2n);
    await pool.query(`DELETE FROM public.transaction_refund_links ${byRefund}`, [refund]);
    expect(await revision(a)).toBe(before + 3n);
    expect(await revision(b)).toBe(neighbour);
  });

  it("advances both households when a link row is reassigned between them", async () => {
    await link(refund, expense);
    const before = await revision(a), neighbour = await revision(b);
    await pool.query(`UPDATE public.transaction_refund_links
      SET household_id = $2, refund_transaction_id = $3, original_transaction_id = $4 WHERE refund_transaction_id = $1`,
    [refund, b, foreignRefund, foreignExpense]);
    expect(await revision(a)).toBe(before + 1n);
    expect(await revision(b)).toBe(neighbour + 1n);
  });

  it("lets an app role with table rights only link and advance the revision", async () => {
    const role = `fin06_link_probe_${randomUUID().replace(/-/g, "")}`;
    const before = await revision(a);
    const client = await pool.connect();
    try {
      // The role, its grants and the link all end with this rollback.
      await client.query("BEGIN");
      await client.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS`);
      await client.query(`GRANT "${role}" TO CURRENT_USER`);
      await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await client.query(`GRANT INSERT ON TABLE public.transaction_refund_links TO "${role}"`);
      await client.query(`SET LOCAL ROLE "${role}"`);
      const { rows: [access] } = await client.query(`SELECT current_user AS actor,
        has_function_privilege(current_user, 'public.observe_report_export_visibility()', 'EXECUTE') AS observer,
        has_table_privilege(current_user, 'public.report_export_visibility_revisions', 'UPDATE') AS revisions`);
      expect(access).toEqual({ actor: role, observer: false, revisions: false });
      await link(refund, expense, a, client);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("RESET ROLE");
      const { rows } = await client.query<{ revision: string }>(
        "SELECT public.read_report_export_visibility_revision($1::uuid, false)::text AS revision", [a]);
      expect(BigInt(rows[0].revision)).toBe(before + 1n);
    } finally {
      try { await client.query("ROLLBACK"); } finally { client.release(); }
    }
    expect(await revision(a)).toBe(before);
  });

  it("leaves the export revision unchanged when the link rolls back", async () => {
    const before = await revision(a);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await link(refund, expense, a, client);
    } finally {
      try { await client.query("ROLLBACK"); } finally { client.release(); }
    }
    expect(await linksOf(a)).toEqual([]);
    expect(await revision(a)).toBe(before);
  });

  it("drops the link, and keeps the other transaction, when either side is hard deleted", async () => {
    for (const [removed, kept] of [[expense, refund], [refund, otherExpense]]) {
      await link(refund, removed === expense ? expense : otherExpense);
      await db.delete(transactions).where(eq(transactions.id, removed));
      expect(await linksOf(a)).toEqual([]);
      expect(await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.id, kept))).toEqual([{ id: kept }]);
    }
  });
});

describe("FIN-06 household erasure with a linked refund", () => {
  const householdId = randomUUID(), neighbourId = randomUUID(), userId = randomUUID();
  const email = `fin06-erasure-${userId}@example.invalid`;

  async function seedLinkedPair(household: string) {
    const [account] = await db.insert(accounts).values({ householdId: household, name: "Synthetic erasure cash", type: "checking", currency: "ZMW" })
      .returning({ id: accounts.id });
    const pair = { original: randomUUID(), refund: randomUUID() };
    await db.insert(transactions).values([
      { id: pair.original, householdId: household, accountId: account.id, date: "2026-09-10", name: "Synthetic erased expense",
        amount: "100.00", currency: "ZMW", type: "expense" },
      { id: pair.refund, householdId: household, accountId: account.id, date: "2026-10-05", name: "Synthetic erased refund",
        amount: "25.00", currency: "ZMW", type: "income" },
    ]);
    await pool.query(`INSERT INTO public.transaction_refund_links (refund_transaction_id, original_transaction_id, household_id)
      VALUES ($1, $2, $3)`, [pair.refund, pair.original, household]);
    return pair;
  }

  afterAll(async () => {
    await db.delete(transactions).where(inArray(transactions.householdId, [householdId, neighbourId]));
    await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
    await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
    await db.delete(households).where(inArray(households.id, [householdId, neighbourId]));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("erases the last member's household with its link and leaves another household's link alone", async () => {
    await db.insert(households).values([
      { id: householdId, name: "Synthetic FIN-06 erasure", currency: "ZMW" },
      { id: neighbourId, name: "Synthetic FIN-06 neighbour", currency: "ZMW" },
    ]);
    await db.insert(users).values({ id: userId, email, username: `fin06-erasure-${userId}`, passwordHash: "synthetic-unusable-hash", emailVerified: true });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    await seedLinkedPair(householdId);
    const kept = await seedLinkedPair(neighbourId);

    expect(await eraseAccount({ userId, householdId, userEmail: email })).toEqual({ householdDeleted: true });

    expect(await db.select({ id: households.id }).from(households).where(eq(households.id, householdId))).toEqual([]);
    expect(await linksOf(householdId)).toEqual([]);
    expect(await linksOf(neighbourId)).toEqual([kept]);
  });
});
