import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  accounts, budgetPeriods, budgets, categories, categoryGroups, holdings, households, investmentTransactions,
  outboxEvents, recurringTransactionHistory, recurringTransactions, securities, transactions, transactionSplits,
} from "@shared/schema";
import { db, pool } from "../../../db";
import { a, b, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

type RevisionConnection = Pick<PoolClient, "query">;

async function readRevision(householdId: string, hold = false, connection: RevisionConnection = pool) {
  const { rows } = await connection.query<{ revision: string | null }>(
    "SELECT public.read_report_export_visibility_revision($1::uuid, $2::boolean)::text AS revision", [householdId, hold],
  );
  expect(rows).toHaveLength(1);
  return rows[0].revision;
}

async function currentRevision(householdId: string) {
  const revision = await readRevision(householdId);
  if (revision === null) throw new Error("Fixture household has no export visibility revision");
  return BigInt(revision);
}

async function pendingCount(householdIds: string[], connection: RevisionConnection = pool) {
  const { rows } = await connection.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM public.report_export_visibility_pending WHERE household_id = ANY($1::uuid[])",
    [householdIds],
  );
  return rows[0].count;
}

async function withOpenTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // A blocking implementation fails with statement cancellation, distinguishable
    // from the expected NOWAIT response.
    await client.query("SET LOCAL statement_timeout = '8s'");
    return await run(client);
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
}

async function markAccountPrivate(client: PoolClient, householdId: string, accountId: string) {
  const { rows } = await client.query<{ is_private: boolean }>(
    "UPDATE public.accounts SET is_private = true WHERE household_id = $1 AND id = $2 RETURNING is_private",
    [householdId, accountId],
  );
  expect(rows).toEqual([{ is_private: true }]);
}

const signed = (test: request.Test, role: "owner" | "admin" = "owner") => test
  .set("Cookie", actors.get(role)!.cookie)
  .set("X-Capital-Subject", actors.get(role)!.id)
  .set("X-Capital-Household", a);

const cleanEvents = () => db.delete(outboxEvents).where(inArray(outboxEvents.householdId, [a, b]));

describe("C3-13 aggregate export visibility revision storage", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => { await cleanEvents(); await resetAccountsAndMembership(); });
  afterAll(async () => { await cleanEvents(); await stop(); });

  it("initializes a real new household at zero and removes its revision on household deletion", async () => {
    const householdId = randomUUID();
    try {
      expect(await readRevision(householdId)).toBeNull();
      expect(await readRevision(householdId, true)).toBeNull();
      await db.insert(households).values({ id: householdId, name: "Synthetic export revision household", currency: "ZMW" });
      const { rows } = await pool.query(
        "SELECT household_id, revision::text AS revision FROM public.report_export_visibility_revisions WHERE household_id=$1",
        [householdId],
      );
      expect(rows).toEqual([{ household_id: householdId, revision: "0" }]);
      expect(await readRevision(householdId)).toBe("0");
      expect(await readRevision(householdId, true)).toBe("0");
      await db.insert(accounts).values({ householdId, name: "Synthetic export revision cash", type: "checking" });
      expect(await readRevision(householdId)).toBe("1");

      await db.delete(households).where(eq(households.id, householdId));
      expect(await readRevision(householdId)).toBeNull();
      expect(await pendingCount([householdId])).toBe(0);
      const remaining = await pool.query("SELECT 1 FROM public.report_export_visibility_revisions WHERE household_id=$1", [householdId]);
      expect(remaining.rows).toEqual([]);
    } finally {
      await db.delete(households).where(eq(households.id, householdId));
    }
  });

  it("advances on both committed signed custody changes and leaves numeric-only edits and the other household unchanged", async () => {
    const posted = await signed(request(app).post("/api/transactions")).send({
      accountId: ids.sharedAccount, date: "2026-10-07", name: "Synthetic revision expense", type: "expense",
      amount: { amount: "21.37", currency: "ZMW" }, isPrivate: false, idempotencyKey: randomUUID(),
    }).expect(201);
    const expenseId = posted.body.data.id as string;
    const before = await currentRevision(a);
    const neighbor = await currentRevision(b);
    const accountPath = `/api/accounts/${ids.sharedAccount}`;
    await signed(request(app).get(accountPath), "admin").expect(200);

    const edited = await signed(request(app).put(`/api/transactions/${expenseId}`))
      .send({ amount: { amount: "24.93", currency: "ZMW" } }).expect(200);
    expect(edited.body.data).toMatchObject({ id: expenseId, accountId: ids.sharedAccount, isPrivate: false,
      amount: { amount: "24.93", currency: "ZMW" },
    });
    const [stored] = await db.select({ amount: transactions.amount }).from(transactions).where(eq(transactions.id, expenseId));
    expect(stored?.amount).toBe("24.93");
    expect(await currentRevision(a)).toBe(before);

    for (const [isPrivate, revision] of [[true, before + 1n], [false, before + 2n]] as const) {
      const response = await signed(request(app).put(accountPath)).send({ isPrivate }).expect(200);
      expect(response.body.data).toMatchObject({ id: ids.sharedAccount, isPrivate });
      await signed(request(app).get(accountPath), "admin").expect(isPrivate ? 404 : 200);
      expect(await currentRevision(a)).toBe(revision);
      expect(await currentRevision(b)).toBe(neighbor);
      expect(await pendingCount([a, b])).toBe(0);
    }
  });

  it("advances only the account household on a classification repair with a retained foreign transfer link", async () => {
    const accountId = randomUUID();
    const transferId = randomUUID();
    try {
      await db.insert(accounts).values({ id: accountId, householdId: a, ownerUserId: actors.get("owner")!.id,
        name: "Synthetic misclassified liability", type: "credit", currency: "ZMW", isAsset: true });
      await withOpenTransaction(async fixture => {
        // Model a row retained by the NOT VALID foreign key in migration 0024.
        // The fixture role is local to this insert; the repair uses normal triggers.
        await fixture.query("SET LOCAL session_replication_role = 'replica'");
        await fixture.query(`INSERT INTO public.transactions
          (id, household_id, account_id, transfer_account_id, owner_user_id, name, date, amount, currency, type)
          VALUES ($1, $2, $3, $4, $5, 'Synthetic retained foreign transfer', '2026-10-07', '12.50', 'ZMW', 'transfer')`,
        [transferId, b, ids.foreignAccount, accountId, actors.get("outsider")!.id]);
        await fixture.query("COMMIT");
      });
      const [link] = await db.select({ householdId: transactions.householdId, accountId: transactions.accountId,
        transferAccountId: transactions.transferAccountId, type: transactions.type, deletedAt: transactions.deletedAt,
        isExcludedFromReports: transactions.isExcludedFromReports })
        .from(transactions).where(eq(transactions.id, transferId));
      expect(link).toEqual({ householdId: b, accountId: ids.foreignAccount, transferAccountId: accountId,
        type: "transfer", deletedAt: null, isExcludedFromReports: false });
      const before = await currentRevision(a);
      const neighbor = await currentRevision(b);

      const [repaired] = await db.update(accounts).set({ isAsset: false }).where(eq(accounts.id, accountId))
        .returning({ householdId: accounts.householdId, type: accounts.type, isAsset: accounts.isAsset });
      expect(repaired).toEqual({ householdId: a, type: "credit", isAsset: false });
      expect(await currentRevision(a)).toBe(before + 1n);
      expect(await currentRevision(b)).toBe(neighbor);
      expect(await pendingCount([a, b])).toBe(0);
    } finally {
      await db.delete(transactions).where(eq(transactions.id, transferId));
      await db.delete(accounts).where(eq(accounts.id, accountId));
    }
  });

  it("advances once for each signed recurring rule, link, and pause commit", async () => {
    const posted = await signed(request(app).post("/api/transactions")).send({
      accountId: ids.sharedAccount, date: "2026-10-07", name: "Synthetic recurring forecast expense", type: "expense",
      amount: { amount: "12.50", currency: "ZMW" }, idempotencyKey: randomUUID(),
    }).expect(201);
    const transactionId = posted.body.data.id as string;
    const before = await currentRevision(a);
    const neighbor = await currentRevision(b);
    const expectCommitted = async (delta: bigint) => {
      expect(await currentRevision(a)).toBe(before + delta);
      expect(await currentRevision(b)).toBe(neighbor);
      expect(await pendingCount([a, b])).toBe(0);
    };

    const created = await signed(request(app).post("/api/recurring")).send({
      accountId: ids.sharedAccount, name: "Synthetic forecast schedule", type: "expense", frequency: "monthly",
      amount: { amount: "12.50", currency: "ZMW" }, nextDueDate: "2026-11-07", autoLinkEnabled: false,
    }).expect(201);
    const ruleId = created.body.data.id as string;
    try {
      await expectCommitted(1n);
      // The posted date precedes the next due date, so linking changes the
      // rule's sources and provenance without advancing its schedule.
      const linked = await signed(request(app).post(`/api/recurring/${ruleId}/link`)).send({ transactionId }).expect(200);
      expect(linked.body.data).toMatchObject({ recurringTransactionId: ruleId, transactionId });
      const [source] = await db.select({ recurringTransactionId: transactions.recurringTransactionId })
        .from(transactions).where(eq(transactions.id, transactionId));
      expect(source?.recurringTransactionId).toBe(ruleId);
      const history = await db.select({ action: recurringTransactionHistory.action, transactionId: recurringTransactionHistory.linkedTransactionId })
        .from(recurringTransactionHistory).where(eq(recurringTransactionHistory.recurringTransactionId, ruleId));
      expect(history).toContainEqual({ action: "linked", transactionId });
      const [rule] = await db.select({ nextDueDate: recurringTransactions.nextDueDate })
        .from(recurringTransactions).where(eq(recurringTransactions.id, ruleId));
      expect(rule?.nextDueDate).toBe("2026-11-07");
      await expectCommitted(2n);

      const paused = await signed(request(app).post(`/api/recurring/${ruleId}/pause`)).send({}).expect(200);
      expect(paused.body.data).toMatchObject({ id: ruleId, isPaused: true });
      await expectCommitted(3n);
    } finally {
      await db.delete(recurringTransactions).where(eq(recurringTransactions.id, ruleId));
    }
  });

  it("advances when a legacy standalone dividend is assigned to its matching holding", async () => {
    const accountId = randomUUID(), securityId = randomUUID(), holdingId = randomUUID(), activityId = randomUUID();
    try {
      await db.insert(accounts).values({ id: accountId, householdId: a, ownerUserId: actors.get("owner")!.id,
        name: "Synthetic revision custody", type: "investment", currency: "ZMW" });
      await db.insert(securities).values({ id: securityId, symbol: `CR${securityId.slice(0, 8)}`,
        name: "Synthetic revision security", type: "stock", currency: "ZMW" });
      await db.insert(holdings).values({ id: holdingId, householdId: a, accountId, securityId, quantity: "1.00000000" });
      // The historical row has its original account and security and no
      // attached ledger receipt or holding. The fixture fills only the holding reference.
      await db.insert(investmentTransactions).values({ id: activityId, householdId: a, accountId, securityId,
        currency: "ZMW", type: "dividend", amount: "4.75", transactionDate: "2026-10-07" });
      const before = await currentRevision(a);
      const neighbor = await currentRevision(b);

      const [activity] = await db.update(investmentTransactions).set({ holdingId })
        .where(eq(investmentTransactions.id, activityId)).returning({ holdingId: investmentTransactions.holdingId });
      expect(activity).toEqual({ holdingId });
      expect(await currentRevision(a)).toBe(before + 1n);
      expect(await currentRevision(b)).toBe(neighbor);
      expect(await pendingCount([a, b])).toBe(0);
    } finally {
      await db.delete(investmentTransactions).where(eq(investmentTransactions.id, activityId));
      await db.delete(holdings).where(eq(holdings.id, holdingId));
      await db.delete(securities).where(eq(securities.id, securityId));
      await db.delete(accounts).where(eq(accounts.id, accountId));
    }
  });

  it("advances for default and period budget currency changes while retaining amount-only behavior", async () => {
    const groupId = randomUUID(), categoryId = randomUUID(), budgetId = randomUUID(), periodId = randomUUID();
    try {
      await db.insert(categoryGroups).values({ id: groupId, householdId: a, name: "Synthetic revision plans", type: "expenses", displayOrder: 0 });
      await db.insert(categories).values({ id: categoryId, householdId: a, groupId, name: "Synthetic revision groceries", displayOrder: 0 });
      await db.insert(budgets).values({ id: budgetId, householdId: a, categoryId, name: "Synthetic revision limit", amount: "100.00", currency: "ZMW" });
      await db.insert(budgetPeriods).values({ id: periodId, budgetId, startDate: "2026-10-01", endDate: "2026-10-31",
        budgetAmount: "90.00", currency: "ZMW" });
      const before = await currentRevision(a);
      const neighbor = await currentRevision(b);
      const expectCommitted = async (delta: bigint) => {
        expect(await currentRevision(a)).toBe(before + delta);
        expect(await currentRevision(b)).toBe(neighbor);
        expect(await pendingCount([a, b])).toBe(0);
      };

      const [defaultAmount] = await db.update(budgets).set({ amount: "105.00" }).where(eq(budgets.id, budgetId))
        .returning({ amount: budgets.amount, currency: budgets.currency });
      expect(defaultAmount).toEqual({ amount: "105.00", currency: "ZMW" });
      const [periodAmount] = await db.update(budgetPeriods).set({ budgetAmount: "95.00" }).where(eq(budgetPeriods.id, periodId))
        .returning({ amount: budgetPeriods.budgetAmount, currency: budgetPeriods.currency });
      expect(periodAmount).toEqual({ amount: "95.00", currency: "ZMW" });
      await expectCommitted(0n);

      const [defaultCurrency] = await db.update(budgets).set({ currency: "USD" }).where(eq(budgets.id, budgetId))
        .returning({ amount: budgets.amount, currency: budgets.currency });
      expect(defaultCurrency).toEqual({ amount: "105.00", currency: "USD" });
      await expectCommitted(1n);
      const [periodCurrency] = await db.update(budgetPeriods).set({ currency: "USD" }).where(eq(budgetPeriods.id, periodId))
        .returning({ amount: budgetPeriods.budgetAmount, currency: budgetPeriods.currency });
      expect(periodCurrency).toEqual({ amount: "95.00", currency: "USD" });
      await expectCommitted(2n);
    } finally {
      await db.delete(budgets).where(eq(budgets.id, budgetId));
      await db.delete(categories).where(eq(categories.id, categoryId));
      await db.delete(categoryGroups).where(eq(categoryGroups.id, groupId));
    }
  });

  it("coalesces multiple changes in one household into one deferred bump and rolls it back with the changes", async () => {
    const before = await currentRevision(a);
    await withOpenTransaction(async writer => {
      await markAccountPrivate(writer, a, ids.sharedAccount);
      const { rows } = await writer.query(
        "UPDATE public.accounts SET is_private = false WHERE household_id=$1 AND id=$2 RETURNING is_private",
        [a, ids.privateAccount],
      );
      expect(rows).toEqual([{ is_private: false }]);
      expect(await pendingCount([a], writer)).toBe(1);
      expect(await readRevision(a, false, writer)).toBe(String(before));

      await writer.query("SET CONSTRAINTS ALL IMMEDIATE");
      expect(await readRevision(a, false, writer)).toBe(String(before + 1n));
      expect(await pendingCount([a], writer)).toBe(0);
      await withOpenTransaction(async observer => {
        expect(await readRevision(a, false, observer)).toBe(String(before));
      });
    });
    expect(await currentRevision(a)).toBe(before);
    expect(await pendingCount([a, b])).toBe(0);
    const stored = await db.select({ id: accounts.id, isPrivate: accounts.isPrivate })
      .from(accounts).where(inArray(accounts.id, [ids.sharedAccount, ids.privateAccount]));
    expect(Object.fromEntries(stored.map(row => [row.id, row.isPrivate]))).toEqual({
      [ids.sharedAccount]: false, [ids.privateAccount]: true,
    });
  }, 25_000);

  it("bumps both sides of a consistent legacy source move and its current household on direct deletion", async () => {
    const legacyId = randomUUID();
    const initialHome = await currentRevision(a);
    const initialDestination = await currentRevision(b);
    // Ordinary pre-receipt row. Nullable owner and currency are supported stored facts.
    await db.insert(transactions).values({
      id: legacyId, householdId: a, accountId: ids.sharedAccount, ownerUserId: null, currency: null,
      name: "Synthetic legacy export source", date: "2026-10-07", amount: "13.41", type: "expense", isPrivate: false,
    });
    expect(await currentRevision(a)).toBe(initialHome + 1n);
    expect(await currentRevision(b)).toBe(initialDestination);

    const [moved] = await db.update(transactions).set({ householdId: b, accountId: ids.foreignAccount })
      .where(eq(transactions.id, legacyId)).returning({ householdId: transactions.householdId, accountId: transactions.accountId });
    expect(moved).toEqual({ householdId: b, accountId: ids.foreignAccount });
    expect(await currentRevision(a)).toBe(initialHome + 2n);
    expect(await currentRevision(b)).toBe(initialDestination + 1n);

    await db.delete(transactions).where(eq(transactions.id, legacyId));
    expect(await currentRevision(a)).toBe(initialHome + 2n);
    expect(await currentRevision(b)).toBe(initialDestination + 2n);
    expect(await pendingCount([a, b])).toBe(0);
  });

  it("refuses child changes during a parent move and bumps only the destination on retry", async () => {
    const parentId = randomUUID();
    const splitId = randomUUID();
    await db.insert(transactions).values({
      id: parentId, householdId: a, accountId: ids.sharedAccount, ownerUserId: null, currency: null,
      name: "Synthetic legacy split parent", date: "2026-10-07", amount: "13.41", type: "expense", isPrivate: false,
    });
    await db.insert(transactionSplits).values({ id: splitId, transactionId: parentId, amount: "13.41" });
    const home = await currentRevision(a);
    const destination = await currentRevision(b);
    const deleteSplit = (connection: RevisionConnection) => connection.query(
      "DELETE FROM public.transaction_splits WHERE id=$1 AND transaction_id=$2 RETURNING id",
      [splitId, parentId],
    );

    await withOpenTransaction(async mover => {
      const { rows } = await mover.query(
        "UPDATE public.transactions SET household_id=$2, account_id=$3 WHERE id=$1 RETURNING household_id, account_id",
        [parentId, b, ids.foreignAccount],
      );
      expect(rows).toEqual([{ household_id: b, account_id: ids.foreignAccount }]);
      await withOpenTransaction(async editor => {
        expect(await readRevision(a, false, editor)).toBe(String(home));
        expect(await readRevision(b, false, editor)).toBe(String(destination));
        await expect(deleteSplit(editor)).rejects.toMatchObject({ code: "55P03" });
      });
      await mover.query("COMMIT");
    });

    expect(await currentRevision(a)).toBe(home + 1n);
    expect(await currentRevision(b)).toBe(destination + 1n);
    expect((await deleteSplit(pool)).rows).toEqual([{ id: splitId }]);
    expect(await currentRevision(a)).toBe(home + 1n);
    expect(await currentRevision(b)).toBe(destination + 2n);
  }, 25_000);

  it("returns the committed revision on a plain read and refuses a competing publication lock", async () => {
    const before = await currentRevision(a);
    await withOpenTransaction(writer => withOpenTransaction(async reader => {
      await markAccountPrivate(writer, a, ids.sharedAccount);
      await writer.query("SET CONSTRAINTS ALL IMMEDIATE");
      expect(await readRevision(a, false, writer)).toBe(String(before + 1n));
      expect(await readRevision(a, false, reader)).toBe(String(before));
      await expect(readRevision(a, true, reader)).rejects.toMatchObject({ code: "55P03" });
      await reader.query("ROLLBACK");
      await writer.query("COMMIT");
    }));
    expect(await currentRevision(a)).toBe(before + 1n);
    expect(await readRevision(a, true)).toBe(String(before + 1n));
    expect(await pendingCount([a, b])).toBe(0);
  }, 25_000);

  it("limits a nonowner to explicit reader and source-column grants", async () => {
    const role = `c313_revision_probe_${randomUUID().replace(/-/g, "")}`;
    const storage = ["public.report_export_visibility_revisions", "public.report_export_visibility_pending"];
    const reader = "public.read_report_export_visibility_revision(uuid,boolean)";
    const functions = [
      reader,
      "public.initialize_report_export_visibility_revision()",
      "public.queue_report_export_visibility(uuid[])",
      "public.flush_report_export_visibility()",
      "public.observe_report_export_visibility()",
      "public.observe_report_export_visibility_child()",
    ];
    const before = await currentRevision(a);
    const neighbor = await currentRevision(b);
    const client = await pool.connect();
    let created = false;

    async function enterRestrictedTransaction() {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '8s'");
      await client.query(`SET LOCAL ROLE "${role}"`);
    }

    async function expectDenied(run: () => Promise<unknown>) {
      await client.query("SAVEPOINT restricted_probe");
      try {
        await expect(run()).rejects.toMatchObject({ code: "42501" });
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT restricted_probe");
        await client.query("RELEASE SAVEPOINT restricted_probe");
      }
    }

    async function expectPrivileges(executable: string[]) {
      const { rows } = await client.query(`
        SELECT current_user AS actor, r.rolsuper AS superuser, r.rolbypassrls AS bypass_rls,
          EXISTS (
            SELECT 1 FROM pg_catalog.pg_class c
            WHERE c.oid IN (SELECT table_name::regclass FROM pg_catalog.unnest($2::text[]) s(table_name))
              AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
          ) OR EXISTS (
            SELECT 1 FROM pg_catalog.pg_proc p
            WHERE p.oid IN (SELECT signature::regprocedure FROM pg_catalog.unnest($1::text[]) f(signature))
              AND pg_catalog.pg_has_role(current_user, p.proowner, 'MEMBER')
          ) AS owns_storage,
          ARRAY(
            SELECT signature FROM pg_catalog.unnest($1::text[]) f(signature)
            WHERE pg_catalog.has_function_privilege(current_user, signature, 'EXECUTE')
            ORDER BY signature
          ) AS executable,
          EXISTS (
            SELECT 1 FROM pg_catalog.unnest($2::text[]) s(table_name)
            WHERE pg_catalog.has_any_column_privilege(current_user, table_name, 'SELECT,INSERT,UPDATE,REFERENCES')
              OR pg_catalog.has_table_privilege(current_user, table_name, 'DELETE,TRUNCATE,TRIGGER')
          ) AS direct_storage_access
        FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
      `, [functions, storage]);
      expect(rows).toEqual([{
        actor: role, superuser: false, bypass_rls: false, owns_storage: false, executable, direct_storage_access: false,
      }]);
    }

    try {
      await client.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
      created = true;
      await client.query(`GRANT "${role}" TO CURRENT_USER`);
      await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await enterRestrictedTransaction();
      await expectPrivileges([]);
      await expectDenied(() => readRevision(a, false, client));
      await client.query("ROLLBACK");

      await client.query(`GRANT EXECUTE ON FUNCTION ${reader} TO "${role}"`);
      await enterRestrictedTransaction();
      await expectPrivileges([reader]);
      expect(await readRevision(a, false, client)).toBe(String(before));
      expect(await readRevision(a, true, client)).toBe(String(before));
      await withOpenTransaction(async observer => {
        await expect(observer.query(
          "SELECT 1 FROM public.report_export_visibility_revisions WHERE household_id=$1 FOR UPDATE NOWAIT", [a],
        )).rejects.toMatchObject({ code: "55P03" });
      });
      await expectDenied(() => client.query(
        "UPDATE public.report_export_visibility_revisions SET revision=revision+1 WHERE household_id=$1", [a],
      ));
      await expectDenied(() => client.query(
        "INSERT INTO public.report_export_visibility_pending (xact_id, household_id) VALUES (pg_catalog.pg_current_xact_id()::text, $1)", [a],
      ));
      await expectDenied(() => markAccountPrivate(client, a, ids.sharedAccount));
      await client.query("ROLLBACK");

      await client.query(`GRANT SELECT (id, household_id, is_private), UPDATE (is_private) ON TABLE public.accounts TO "${role}"`);
      await enterRestrictedTransaction();
      await expectPrivileges([reader]);
      await markAccountPrivate(client, a, ids.sharedAccount);
      await client.query("COMMIT");
      const [source] = await db.select({ isPrivate: accounts.isPrivate }).from(accounts).where(eq(accounts.id, ids.sharedAccount));
      expect(source?.isPrivate).toBe(true);
      expect(await currentRevision(a)).toBe(before + 1n);
      expect(await currentRevision(b)).toBe(neighbor);
    } finally {
      try {
        await client.query("ROLLBACK");
        if (created) {
          await client.query(`DROP OWNED BY "${role}"`);
          await client.query(`DROP ROLE "${role}"`);
        }
      } finally {
        client.release();
      }
    }
  }, 30_000);

  it("holds publication through the transaction and takes late revision locks in household order", async () => {
    const [low, high] = [a, b].sort();
    const sourceAccount = { [a]: ids.sharedAccount, [b]: ids.foreignAccount };
    const lowBefore = await currentRevision(low);
    const highBefore = await currentRevision(high);
    await withOpenTransaction(writer => withOpenTransaction(async reader => {
      const writerPid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const readerPid = (await reader.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      expect(writerPid).not.toBe(readerPid);
      expect(await readRevision(high, true, reader)).toBe(String(highBefore));
      // Send changes in reverse order. The writer can stage both while the
      // publication lock is held, then must take lower before higher at commit.
      await markAccountPrivate(writer, high, sourceAccount[high]);
      await markAccountPrivate(writer, low, sourceAccount[low]);
      expect(await readRevision(low, false, writer)).toBe(String(lowBefore));
      expect(await readRevision(high, false, writer)).toBe(String(highBefore));
      const commit = writer.query("COMMIT");
      const drained = Promise.allSettled([commit]);
      try {
        await expect.poll(async () => (await reader.query<{ blocked: boolean }>(
          "SELECT $2::int = ANY(pg_catalog.pg_blocking_pids($1::int)) AS blocked", [writerPid, readerPid],
        )).rows[0].blocked, { timeout: 4_000 }).toBe(true);
        expect(await readRevision(low, false, reader)).toBe(String(lowBefore));
        await reader.query("SAVEPOINT lower_revision");
        await expect(readRevision(low, true, reader)).rejects.toMatchObject({ code: "55P03" });
        await reader.query("ROLLBACK TO SAVEPOINT lower_revision");
        await reader.query("COMMIT");
        await commit;
      } finally {
        // Release the publication lock before draining any blocked writer.
        try { await reader.query("ROLLBACK"); } finally { await drained; }
      }
    }));
    expect(await currentRevision(low)).toBe(lowBefore + 1n);
    expect(await currentRevision(high)).toBe(highBefore + 1n);
    expect(await pendingCount([a, b])).toBe(0);
  }, 30_000);
});
