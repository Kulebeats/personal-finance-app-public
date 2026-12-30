import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountBalanceSnapshots, accounts, households } from "@shared/schema";
import { db, pool } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, ids, reset, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

// NEW-32 / FIN-13: every account write and its one audit row commit in one
// transaction. A failing audit insert must leave no write behind.
const trigger = `new32_account_${randomUUID().replaceAll("-", "")}`;
const password = "SyntheticR04Tags123!";
// 22:30 UTC on 5 Oct is already 6 Oct in Lusaka (UTC+2).
const pinnedInstant = new Date("2026-10-05T22:30:00Z");

const signed = (call: request.Test, role: Role = "member") => call
  .set("Cookie", actors.get(role)!.cookie)
  .set("X-Capital-Subject", actors.get(role)!.id).set("X-Capital-Household", a);

type AccountWrite = {
  name: string;
  action: "CREATE" | "UPDATE" | "DELETE";
  entityType: "account" | "transaction" | "balance_history_import";
  prepare?: () => Promise<void>;
  send: () => request.Test;
};

const writes: AccountWrite[] = [
  { name: "update", action: "UPDATE", entityType: "account",
    send: () => signed(request(app).put(`/api/accounts/${ids.sharedAccount}`)).send({ name: "NEW32 renamed" }) },
  { name: "settings", action: "UPDATE", entityType: "account",
    send: () => signed(request(app).patch(`/api/accounts/${ids.sharedAccount}/settings`)).send({ isHidden: true }) },
  { name: "archive", action: "UPDATE", entityType: "account",
    send: () => signed(request(app).post(`/api/accounts/${ids.sharedAccount}/archive`)) },
  { name: "unarchive", action: "UPDATE", entityType: "account",
    prepare: async () => { await db.update(accounts).set({ isArchived: true }).where(eq(accounts.id, ids.sharedAccount)); },
    send: () => signed(request(app).post(`/api/accounts/${ids.sharedAccount}/unarchive`)) },
  { name: "adjust-balance", action: "CREATE", entityType: "transaction",
    send: () => signed(request(app).post(`/api/accounts/${ids.sharedAccount}/adjust-balance`))
      .send({ amount: "10.00", isIncrease: true }) },
  { name: "balance-history import", action: "CREATE", entityType: "balance_history_import",
    send: () => signed(request(app).post(`/api/accounts/${ids.sharedAccount}/balance-history/import`))
      .send({ data: [{ date: "2026-10-01", amount: "900.00" }] }) },
  { name: "delete", action: "DELETE", entityType: "account",
    prepare: async () => {
      await signed(request(app).post("/api/settings/security/step-up")).send({ password }).expect(200);
    },
    send: () => signed(request(app).delete(`/api/accounts/${ids.sharedAccount}`)) },
];

async function state() {
  const actorIds = Array.from(actors.values(), actor => actor.id);
  return {
    accounts: (await pool.query("select * from accounts where household_id=$1 order by id", [a])).rows,
    transactions: (await pool.query("select * from transactions where household_id=$1 order by id", [a])).rows,
    snapshots: (await pool.query("select s.* from account_balance_snapshots s join accounts x on x.id=s.account_id where x.household_id=$1 order by s.account_id,s.date", [a])).rows,
    audits: (await pool.query("select * from audit_logs where household_id=$1 or user_id=any($2::uuid[]) order by id", [a, actorIds])).rows,
  };
}
type State = Awaited<ReturnType<typeof state>>;
const added = (before: State, after: State) => after.audits.filter(row => !before.audits.some(prior => prior.id === row.id));

function importHistory(role: Role, accountId = ids.sharedAccount) {
  return signed(request(app).post(`/api/accounts/${accountId}/balance-history/import`), role)
    .send({ data: [{ date: "2026-10-01", amount: "900.00" }, { date: "2026-10-06", amount: "950.00" }] })
    .timeout({ deadline: 10_000 });
}

async function waitForBlockedRequest(blockerPid: number) {
  for (let tries = 0; tries < 100; tries++) {
    const blocked = await pool.query("select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [blockerPid]);
    if (blocked.rows.length > 0) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("The request did not wait for the held database row");
}

async function importAfterConcurrentChange(
  role: Role,
  change: (side: PoolClient) => Promise<void>,
  beforeCommit?: (side: PoolClient) => Promise<void>,
) {
  const side = await pool.connect();
  let pending: Promise<request.Response> | undefined;
  try {
    await side.query("BEGIN");
    const { rows: [{ pid }] } = await side.query("select pg_backend_pid() as pid");
    await change(side);
    // Ordinary admission reads can still see the previously committed grant and custody.
    pending = importHistory(role).then(result => result);
    await waitForBlockedRequest(pid);
    await beforeCommit?.(side);
    await side.query("COMMIT");
    return await pending;
  } finally {
    await side.query("ROLLBACK").catch(() => undefined);
    side.release();
    await pending?.catch(() => undefined);
  }
}

async function privatizeAccount(side: PoolClient) {
  await side.query("select id from accounts where id=$1 for update", [ids.sharedAccount]);
  await side.query("update accounts set is_private=true, name=$2 where id=$1", [ids.sharedAccount, "NEW32 private"]);
}

async function dropFailure() {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_logs; DROP FUNCTION IF EXISTS ${trigger}()`);
}
async function rejectAuditsBy(role: Role) {
  await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.user_id='${actors.get(role)!.id}'::uuid THEN
        RAISE EXCEPTION 'Synthetic mandatory account audit failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
}

describe("NEW-32 account writes commit with exactly one audit row", () => {
  beforeAll(async () => {
    await start();
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
  }, 30_000);
  beforeEach(async () => {
    await dropFailure();
    await reset();
    await pool.query("delete from account_balance_snapshots where account_id=$1", [ids.sharedAccount]);
    vi.spyOn(calendarClock, "now").mockReturnValue(pinnedInstant);
  });
  afterEach(async () => { vi.restoreAllMocks(); await dropFailure(); });
  afterAll(async () => { await dropFailure(); await stop(); });

  it.each(writes)("$name writes one $action $entityType audit row with the write", async write => {
    await write.prepare?.();
    const before = await state();
    const result = await write.send();
    expect(result.status).toBe(200);
    const after = await state();
    const rows = added(before, after);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ household_id: a, user_id: actors.get("member")!.id,
      action: write.action, entity_type: write.entityType });
    if (write.entityType === "account" || write.entityType === "balance_history_import") {
      expect(rows[0].entity_id).toBe(ids.sharedAccount);
    }
    if (write.name === "settings") expect(rows[0].details.operation).toBe("updateSettings");
  });

  it("audits the earliest and latest imported dates even when the request is unsorted", async () => {
    await db.insert(accountBalanceSnapshots).values({
      accountId: ids.sharedAccount, date: "2026-10-04", balance: "25.00",
    });
    const before = await state();
    const result = await signed(request(app).post(`/api/accounts/${ids.sharedAccount}/balance-history/import`))
      .send({ data: [
        { date: "2026-10-04", amount: "904.25" },
        { date: "2026-10-06", amount: "906.75" },
        { date: "2026-10-01", amount: "901.50" },
      ] }).expect(200);

    expect(result.body.data).toEqual({ imported: 3 });
    expect(await db.select({ date: accountBalanceSnapshots.date, balance: accountBalanceSnapshots.balance })
      .from(accountBalanceSnapshots).where(eq(accountBalanceSnapshots.accountId, ids.sharedAccount))
      .orderBy(accountBalanceSnapshots.date)).toEqual([
      { date: "2026-10-01", balance: "901.50" },
      { date: "2026-10-04", balance: "904.25" },
      { date: "2026-10-06", balance: "906.75" },
    ]);
    const after = await state();
    expect(after.accounts).toEqual(before.accounts);
    expect(after.transactions).toEqual(before.transactions);
    expect(added(before, after)).toEqual([expect.objectContaining({
      household_id: a, user_id: actors.get("member")!.id, action: "CREATE",
      entity_type: "balance_history_import", entity_id: ids.sharedAccount,
      details: { newValue: {
        accountId: ids.sharedAccount, accountName: "A5 SHARED", imported: 3,
        dateRange: { start: "2026-10-01", end: "2026-10-06" },
      } },
    })]);
  });

  it.each(["10000000000000.00", "-10000000000000.00", "9999999999999.990"])(
    "rejects an invalid second balance of %s without committing the first overwrite",
    async amount => {
      await db.insert(accountBalanceSnapshots).values({ accountId: ids.sharedAccount, date: "2026-10-01", balance: "25.00" });
      const before = await state();
      const rejected = await signed(request(app).post(`/api/accounts/${ids.sharedAccount}/balance-history/import`))
        .send({ data: [
          { date: "2026-10-01", amount: "912.25" },
          { date: "2026-10-02", amount },
        ] });

      expect.soft(rejected.status).toBe(400);
      expect.soft(rejected.body).toMatchObject({ success: false, error: {
        code: "VALIDATION_ERROR", fields: [{ field: "data.1.amount", message: expect.any(String) }],
      } });
      expect(await state()).toEqual(before);
    },
  );

  it("imports both signed balance limits with exact cents, including padding and numeric input", async () => {
    const max = "9999999999999.99";
    const before = await state();
    const result = await signed(request(app).post(`/api/accounts/${ids.sharedAccount}/balance-history/import`))
      .send({ data: [
        { date: "2026-10-01", amount: max },
        { date: "2026-10-02", amount: `-${max}` },
        { date: "2026-10-03", amount: `0000${max}` },
        { date: "2026-10-04", amount: `-0000${max}` },
        { date: "2026-10-05", amount: 42.5 },
        { date: "2026-10-06", amount: "00000000000000.00" },
      ] }).expect(200);

    expect(result.body.data).toEqual({ imported: 6 });
    expect(await db.select({ date: accountBalanceSnapshots.date, balance: accountBalanceSnapshots.balance })
      .from(accountBalanceSnapshots).where(eq(accountBalanceSnapshots.accountId, ids.sharedAccount))
      .orderBy(accountBalanceSnapshots.date)).toEqual([
      { date: "2026-10-01", balance: max },
      { date: "2026-10-02", balance: `-${max}` },
      { date: "2026-10-03", balance: max },
      { date: "2026-10-04", balance: `-${max}` },
      { date: "2026-10-05", balance: "42.50" },
      { date: "2026-10-06", balance: "0.00" },
    ]);
    const after = await state();
    expect(after.accounts).toEqual(before.accounts);
    expect(after.transactions).toEqual(before.transactions);
    expect(added(before, after)).toEqual([expect.objectContaining({
      household_id: a, user_id: actors.get("member")!.id, action: "CREATE",
      entity_type: "balance_history_import", entity_id: ids.sharedAccount,
    })]);
  });

  it("refuses a signed member when the target becomes another user's private account", async () => {
    await db.insert(accountBalanceSnapshots).values({ accountId: ids.sharedAccount, date: "2026-10-01", balance: "25.00" });
    const before = await state();
    const denied = await importAfterConcurrentChange("member", privatizeAccount);
    const missing = await importHistory("member", randomUUID()).expect(404);
    expect.soft(denied.status).toBe(404);
    expect.soft(denied.body.error).toMatchObject({ code: missing.body.error.code, message: missing.body.error.message });
    const after = await state();
    expect(after.snapshots).toEqual(before.snapshots);
    expect(after.transactions).toEqual(before.transactions);
    expect(after.audits).toEqual(before.audits);
  });

  it("uses the locked private audience and name when the signed owner can still import", async () => {
    const before = await state();
    const result = await importAfterConcurrentChange("owner", privatizeAccount);
    expect(result.status).toBe(200);
    expect(result.body.data).toEqual({ imported: 2 });
    const after = await state();
    expect(added(before, after)).toEqual([expect.objectContaining({
      household_id: null, user_id: actors.get("owner")!.id, action: "CREATE",
      entity_type: "balance_history_import", entity_id: ids.sharedAccount,
      details: { newValue: {
        accountId: ids.sharedAccount, accountName: "NEW32 private", imported: 2,
        dateRange: { start: "2026-10-01", end: "2026-10-06" },
      } },
    })]);
    expect(after.snapshots.filter(row => row.account_id === ids.sharedAccount).map(row => row.balance))
      .toEqual(["900.00", "950.00"]);
    expect(after.transactions).toEqual(before.transactions);
  });

  it("refuses an admitted import after its member loses financial write authority", async () => {
    const before = await state();
    const denied = await importAfterConcurrentChange("member", async side => {
      // Role changes lock the household before changing a member.
      await side.query("select id from households where id=$1 for update", [a]);
      await side.query("update household_members set role='view_only' where household_id=$1 and user_id=$2",
        [a, actors.get("member")!.id]);
    });
    expect.soft(denied.status).toBe(403);
    expect.soft(denied.body.error).toMatchObject({ code: "FORBIDDEN" });
    expect(await state()).toEqual(before);
  });

  it("completes a visible import while the snapshot worker's lock order is in use", async () => {
    await db.insert(accountBalanceSnapshots).values({ accountId: ids.sharedAccount, date: "2026-10-01", balance: "25.00" });
    const before = await state();
    const result = await importAfterConcurrentChange("member", async side => {
      await side.query("update account_balance_snapshots set balance=30 where account_id=$1 and date=$2",
        [ids.sharedAccount, "2026-10-01"]);
    }, async side => {
      // The snapshot worker takes this lock after its snapshot upserts.
      await side.query("select id from accounts where id=$1 for share nowait", [ids.sharedAccount]);
    });
    expect(result.status).toBe(200);
    expect(result.body.data).toEqual({ imported: 2 });
    const after = await state();
    expect(after.snapshots.filter(row => row.account_id === ids.sharedAccount).map(row => row.balance))
      .toEqual(["900.00", "950.00"]);
    expect(added(before, after)).toEqual([expect.objectContaining({
      household_id: a, user_id: actors.get("member")!.id, action: "CREATE",
      entity_type: "balance_history_import", entity_id: ids.sharedAccount,
    })]);
  });

  it("rolls back both the replacement and insertion when a private import's audit fails", async () => {
    await db.update(accounts).set({ isPrivate: true }).where(eq(accounts.id, ids.sharedAccount));
    await db.insert(accountBalanceSnapshots).values({ accountId: ids.sharedAccount, date: "2026-10-01", balance: "25.00" });
    const before = await state();
    await rejectAuditsBy("owner");
    await importHistory("owner").expect(500);
    expect(await state()).toEqual(before);
  });

  it.each(writes)("$name leaves no write behind when its audit insert fails", async write => {
    await write.prepare?.();
    const before = await state();
    await rejectAuditsBy("member");
    const result = await write.send();
    expect.soft(result.status).toBe(500);
    expect(await state()).toEqual(before);
  });

  it("adjust-balance audits its ledger row in the same transaction, dated on the household calendar", async () => {
    const before = await state();
    const result = await signed(request(app).post(`/api/accounts/${ids.sharedAccount}/adjust-balance`))
      .send({ amount: "10.00", isIncrease: true }).expect(200);
    const after = await state();
    const ledger = after.transactions.filter(row => !before.transactions.some(prior => prior.id === row.id));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ id: result.body.data.transactionId, account_id: ids.sharedAccount,
      type: "balance_adjustment", amount: "10.00" });
    // A raw pg date column parses to a JS Date; compare the calendar date as text.
    const [{ day }] = (await pool.query("select date::text as day from transactions where id=$1", [ledger[0].id])).rows;
    expect(day).toBe("2026-10-06");
    expect(after.accounts.find(row => row.id === ids.sharedAccount)!.balance).toBe("998.89");
    const rows = added(before, after);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "CREATE", entity_type: "transaction", entity_id: ledger[0].id });
  });

  it("adjust-balance leaves the balance unchanged when its audit insert fails", async () => {
    const before = await state();
    await rejectAuditsBy("member");
    const result = await signed(request(app).post(`/api/accounts/${ids.sharedAccount}/adjust-balance`))
      .send({ amount: "10.00", isIncrease: false });
    expect.soft(result.status).toBe(500);
    const after = await state();
    expect(after.accounts.find(row => row.id === ids.sharedAccount)!.balance).toBe("988.89");
    expect(after).toEqual(before);
  });

  // Lock order: ledger writers (adjust-balance, transaction create, transfers,
  // GRZ, goals) lock the account row FOR UPDATE, then key-share the household
  // through their rows' household FK. An account writer that held the household
  // FOR UPDATE while waiting for the account would deadlock with them (40P01).
  it.each(writes)("$name waits on a held account row holding no household lock, then completes", async write => {
    await write.prepare?.();
    const before = await state();
    const side = await pool.connect();
    let pending: Promise<request.Response> | undefined;
    try {
      await side.query("BEGIN");
      const sidePid = (await side.query("select pg_backend_pid() as pid")).rows[0].pid;
      await side.query("select id from accounts where id=$1 for update", [ids.sharedAccount]);
      pending = write.send().then(result => result);
      await waitForBlockedRequest(sidePid);
      // What a ledger writer on this account does next; NOWAIT fails at once
      // if the waiting writer already holds the household FOR UPDATE.
      await side.query("select id from households where id=$1 for key share nowait", [a]);
      await side.query("COMMIT");
      const result = await pending;
      expect(result.status).toBe(200);
      expect(added(before, await state())).toHaveLength(1);
    } finally {
      await side.query("ROLLBACK").catch(() => undefined);
      side.release();
      // A RED run must not leave the request running into the next test.
      await pending?.catch(() => undefined);
    }
  });

  it("archiving a private account writes one owner-only audit row", async () => {
    const before = await state();
    await signed(request(app).post(`/api/accounts/${ids.privateAccount}/archive`), "owner").expect(200);
    const rows = added(before, await state());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ household_id: null, user_id: actors.get("owner")!.id,
      action: "UPDATE", entity_type: "account", entity_id: ids.privateAccount });
  });

  it("a private account's settings change writes one owner-only audit row", async () => {
    const before = await state();
    await signed(request(app).patch(`/api/accounts/${ids.privateAccount}/settings`), "owner")
      .send({ isHidden: true }).expect(200);
    const rows = added(before, await state());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ household_id: null, user_id: actors.get("owner")!.id,
      action: "UPDATE", entity_type: "account", entity_id: ids.privateAccount });
    expect(rows[0].details.operation).toBe("updateSettings");
  });
});
