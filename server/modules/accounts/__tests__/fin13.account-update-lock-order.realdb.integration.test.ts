/**
 * FIN-13 follow-up: an audited account update takes its locks in the
 * household -> members -> account order the other writers use — REAL DB,
 * REAL HTTP.
 *
 * Before: updateAccountAudited (AccountAuditedWrites.ts) locked the account
 * row first. Its audit insert then key-shares the household through the
 * audit_logs foreign key, and a custody change key-shares the household and
 * share-locks the members in lockAccountCustody. So it deadlocked, and
 * Postgres aborted one side with 40P01, against:
 * - member removal and leaving (ownership.service.ts): household FOR UPDATE,
 *   member rows, then the leaving member's private accounts;
 * - a transaction tag write (TagWriteRepository.ts): household FOR NO KEY
 *   UPDATE, member rows FOR UPDATE, then the account.
 *
 * Each holder plays one of those writers on its own connection. It holds no
 * users row, and it commits before the test awaits the response (the session
 * store locks users when the response ends).
 *
 * Codex A12: a custody patch that leaves the owner in place reads the owner
 * (B) before it locks the account. If another update changes the owner to C
 * and commits in between, and a tag write by C holds C's member row while it
 * waits on the account, the patch re-reads owner C under the account lock and
 * waits on C's member row: 40P01. That case plays this order. The patch now
 * refuses with 409 when the owner it locked is no longer the account's owner,
 * as lockAccountCustody already did, rather than lock C's row after the account.
 *
 * Codex A12 follow-up: the first A12 fix held the household FOR NO KEY UPDATE
 * across the custody patch. That conflicts with the FOR SHARE that late readers
 * take on the household after they lock an account: recurring pattern
 * confirmation (account FOR SHARE), scheduled recurring processing and budget
 * alert publication (account FOR UPDATE). A patch holding the household and
 * waiting on the account then deadlocks with such a reader. The last cases play
 * both reader orders on a holder, and the real scheduled-processing run.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Client, type PoolClient } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, recurringTransactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { recurringService } from "../../../services/RecurringService";
import { getVerifiedRecurringRuleCurrency, recordRecurringDenomination } from "../../../services/recurring/RecurringDenomination";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

type Step = readonly [sql: string, params: unknown[]];

const REQUEST_DEADLINE_MS = 12_000;
const BARRIER_TIMEOUT_MS = 10_000;
// The app's queries (Drizzle) quote their table names; the holders' raw SQL
// does not, so a barrier on this pattern waits for the account update itself.
const APP_LOCK_QUERY = '"(accounts|households|household_members|audit_logs)"';

const memberId = () => actors.get("member")!.id;
const putAccount = (id: string, body: Record<string, unknown>) => request(app).put(`/api/accounts/${id}`)
  .set("Cookie", actors.get("member")!.cookie)
  .set("X-Capital-Subject", memberId()).set("X-Capital-Household", a)
  .timeout({ deadline: REQUEST_DEADLINE_MS })
  .send(body);

const accountAudits = (id: string) => pool.query(
  "SELECT action FROM audit_logs WHERE entity_type = 'account' AND entity_id = $1", [id]);

/** A private account of the member, as removal and custody changes act on. */
async function seedMemberPrivateAccount(balance = "0.00"): Promise<string> {
  const id = randomUUID();
  await db.insert(accounts).values({ id, householdId: a, name: "FIN13 member private", type: "checking",
    currency: "ZMW", initialBalance: balance, balance, isPrivate: true, ownerUserId: memberId() });
  return id;
}

const CHECKOUT_TIMEOUT_MS = 10_000;

/**
 * One pool client within CHECKOUT_TIMEOUT_MS. A checkout that loses the race
 * releases its client when it arrives, so a slow pool leaks nothing.
 */
async function connectWithin(): Promise<PoolClient> {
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

/**
 * The race helpers' clients, each checkout bounded. If one never comes, the
 * clients already taken are released before the error propagates, so a pool
 * with too few free slots fails the case instead of hanging it.
 */
async function checkoutClients(count: number): Promise<PoolClient[]> {
  const clients: PoolClient[] = [];
  try {
    for (let index = 0; index < count; index++) clients.push(await connectWithin());
    return clients;
  } catch (error) {
    for (const client of clients) client.release();
    throw error;
  }
}

const backendPid = async (client: PoolClient) =>
  (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;

/**
 * Polls on the observer's own connection, taken before any lock is held, so a
 * busy pool cannot stall the barrier past its deadline.
 */
async function poll(observer: PoolClient, sql: string, params: unknown[], failure: string): Promise<void> {
  const deadline = Date.now() + BARRIER_TIMEOUT_MS;
  for (;;) {
    if ((await observer.query(sql, params)).rowCount) return;
    if (Date.now() > deadline) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Resolves once the account update (an app query) waits on a lock held by `holderPid`. */
const waitUntilUpdateBlockedBy = (observer: PoolClient, holderPid: number) => poll(observer,
  "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ~ $2", [holderPid, APP_LOCK_QUERY],
  "The account update never queued behind the holder's locks");

/** Resolves once the backend `pid` waits on any lock. */
const waitUntilWaiting = (observer: PoolClient, pid: number) => poll(observer,
  "SELECT 1 WHERE cardinality(pg_blocking_pids($1)) > 0", [pid], "The tag write never queued on a lock");

/**
 * Takes `first` on a holder connection, starts the request, waits until it
 * queues behind the holder, then takes `then` (the account) and commits. A
 * deadlock shows as `holderError` or as a failed response.
 */
async function race<T>(first: Step[], send: () => PromiseLike<T>, then: Step): Promise<{ response: T; holderError: unknown }> {
  const [observer, holder] = await checkoutClients(2);
  let pending: Promise<T> | undefined;
  let holderError: unknown;
  try {
    await begin(holder);
    for (const [sql, params] of first) await holder.query(sql, params);
    const pid = await backendPid(holder);
    pending = Promise.resolve(send());
    await waitUntilUpdateBlockedBy(observer, pid);
    await holder.query(...then).catch((error: unknown) => { holderError = error; });
    await holder.query(holderError ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    observer.release();
    await pending?.catch(() => undefined);
  }
  return { response: await pending!, holderError };
}

async function begin(client: PoolClient): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL lock_timeout = '5s'");
}

const lockHousehold = (mode: "UPDATE" | "NO KEY UPDATE" | "SHARE"): Step =>
  [`SELECT id FROM households WHERE id = $1 FOR ${mode}`, [a]];
const lockMemberRow = (userId = memberId()): Step =>
  ["SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE", [a, userId]];
const lockAccount = (id: string, mode: "UPDATE" | "SHARE" = "UPDATE"): Step =>
  [`SELECT id FROM accounts WHERE id = $1 FOR ${mode}`, [id]];

type ProcessingResult = Awaited<ReturnType<typeof recurringService.processRecurring>>;
const utcDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** The pid of the app query that waits on a lock held by `holderPid`. */
async function blockedAppQuery(observer: PoolClient, holderPid: number): Promise<number> {
  await waitUntilUpdateBlockedBy(observer, holderPid);
  const { rows } = await observer.query<{ pid: number }>(
    "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ~ $2", [holderPid, APP_LOCK_QUERY]);
  return rows[0].pid;
}

/** pg's Client keeps its backend pid as processID once connected; @types/pg does not declare it. */
type ClientWithPid = { processID: number | null };
function statementText(command: unknown): string {
  if (typeof command === "string") return command;
  return command && typeof command === "object" && "text" in command ? String(command.text) : "";
}

/**
 * While installed, records the backend pid of the first connection that runs
 * a locking select on `table` (the recurring run's rule lock), so a barrier
 * can require that exact waiter. `restore` removes the spy.
 */
function recordLockingBackend(table: string): { pid: () => number | undefined; restore: () => void } {
  let pid: number | undefined;
  const original = Client.prototype.query;
  const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: unknown[]) {
    const text = statementText(args[0]);
    if (pid === undefined && text.includes(`from "${table}"`) && /\bfor update\b/i.test(text)) {
      pid = (this as unknown as ClientWithPid).processID ?? undefined;
    }
    return Reflect.apply(original, this, args);
  } as typeof Client.prototype.query);
  return { pid: () => pid, restore: () => spy.mockRestore() };
}

/**
 * Resolves once the backend `waiterPid()` (the recurring run) waits on
 * `blockerPid` with a query on the households row, or once `isSettled` turns
 * true. A reader that settles without waiting is the outcome the fix wants.
 * Neither within `timeoutMs` means the interleaving never happened, so it
 * throws rather than let the case pass without it (Codex Astra P2). Matching
 * the run's own pid keeps an unrelated household query blocked by the same
 * patch from releasing the barrier.
 */
const READER_WAIT_MS = 5_000;
async function untilHouseholdWaitOrSettled(observer: PoolClient, blockerPid: number, waiterPid: () => number | undefined,
  isSettled: () => boolean, timeoutMs = READER_WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isSettled()) {
    const pid = waiterPid();
    if (pid !== undefined) {
      const { rowCount } = await observer.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $2 AND $1 = ANY(pg_blocking_pids(pid)) AND query ~ '\"households\"'",
        [blockerPid, pid]);
      if (rowCount) return;
    }
    if (Date.now() > deadline) throw new Error("The reader neither queued on the household nor settled");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Scheduled processing (no actor) locks the rule, its account FOR UPDATE, then
 * the household FOR SHARE. The holder plays a tag write's member lock, so the
 * custody patch takes its household lock and queues on the member row. The run
 * then locks the account and reaches the household. The holder commits, and
 * the patch goes on to the account the run holds.
 */
async function processingRace(id: string, asOfDate: string) {
  const [observer, holder] = await checkoutClients(2);
  let pending: Promise<request.Response> | undefined;
  let run: Promise<ProcessingResult> | undefined;
  let runBackend: ReturnType<typeof recordLockingBackend> | undefined;
  try {
    await begin(holder);
    await holder.query(...lockMemberRow());
    pending = Promise.resolve(putAccount(id, { isPrivate: false }));
    const patchPid = await blockedAppQuery(observer, await backendPid(holder));
    let settled = false;
    runBackend = recordLockingBackend("recurring_transactions");
    run = recurringService.processRecurring(a, asOfDate);
    void run.finally(() => { settled = true; }).catch(() => undefined);
    await untilHouseholdWaitOrSettled(observer, patchPid, runBackend.pid, () => settled);
    await holder.query("COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    runBackend?.restore();
    holder.release();
    observer.release();
    await Promise.allSettled([pending, run]);
  }
  return { response: await pending!, result: await run! };
}

/**
 * Codex A12 order. The changer locks the account, so the custody patch reads
 * the owner and queues on the account. A tag write by `newOwner` then takes
 * what locks it can and queues too. The changer moves the owner to `newOwner`
 * and commits, and the custody patch, first in the queue, locks the account.
 * `alsoSet` adds columns to the changer's update (", is_private = true").
 */
async function ownerChangeRace(id: string, newOwner: string, alsoSet = "") {
  const [observer, changer, tagWriter] = await checkoutClients(3);
  let pending: Promise<request.Response> | undefined;
  let tagWrite: Promise<void> | undefined;
  let tagWriterError: unknown;
  try {
    await begin(changer);
    await changer.query(...lockAccount(id));
    pending = Promise.resolve(putAccount(id, { isPrivate: false }));
    await waitUntilUpdateBlockedBy(observer, await backendPid(changer));

    const tagWriterPid = await backendPid(tagWriter);
    await begin(tagWriter);
    tagWrite = (async () => {
      for (const [sql, params] of [lockHousehold("NO KEY UPDATE"), lockMemberRow(newOwner), lockAccount(id)]) {
        await tagWriter.query(sql, params);
      }
    })().catch((error: unknown) => { tagWriterError = error; });
    await waitUntilWaiting(observer, tagWriterPid);

    await changer.query(`UPDATE accounts SET owner_user_id = $2${alsoSet} WHERE id = $1`, [id, newOwner]);
    await changer.query("COMMIT");
    await tagWrite;
    await tagWriter.query(tagWriterError ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await changer.query("ROLLBACK").catch(() => undefined);
    await tagWrite;
    await tagWriter.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    changer.release();
    tagWriter.release();
    observer.release();
    await pending?.catch(() => undefined);
  }
  return { response: await pending!, tagWriterError };
}

describe("FIN-13 audited account update lock order — real DB", () => {
  beforeAll(async () => { await start(); }, 30_000);
  beforeEach(async () => { await reset(); });
  afterAll(async () => { await stop(); });

  it("does not deadlock with a writer that locks the household, then the account", async () => {
    const renamed = "FIN13 lock order renamed";
    const { response, holderError } = await race(
      [lockHousehold("UPDATE")], () => putAccount(ids.sharedAccount, { name: renamed }), lockAccount(ids.sharedAccount));

    expect(holderError).toBeUndefined();
    expect(response.status).toBe(200);
    const [stored] = await db.select({ name: accounts.name }).from(accounts).where(eq(accounts.id, ids.sharedAccount));
    expect(stored.name).toBe(renamed);
    expect((await accountAudits(ids.sharedAccount)).rows.map((row) => row.action)).toEqual(["UPDATE"]);
  });

  // Member removal: household FOR UPDATE, the member's row, then their private accounts.
  it("does not deadlock a custody change with a removal of the account's owner", async () => {
    const id = await seedMemberPrivateAccount();
    const { response, holderError } = await race(
      [lockHousehold("UPDATE"), lockMemberRow()], () => putAccount(id, { isPrivate: false }), lockAccount(id));

    expect(holderError).toBeUndefined();
    expect(response.status).toBe(200);
    const [stored] = await db.select({ isPrivate: accounts.isPrivate }).from(accounts).where(eq(accounts.id, id));
    expect(stored.isPrivate).toBe(false);
    expect((await accountAudits(id)).rows.map((row) => row.action)).toEqual(["UPDATE"]);
  });

  // Tag write: household FOR NO KEY UPDATE, member rows, then the account.
  it("takes the member locks before the account on a custody change, as a tag write does", async () => {
    const id = await seedMemberPrivateAccount();
    const { response, holderError } = await race(
      [lockHousehold("NO KEY UPDATE"), lockMemberRow()], () => putAccount(id, { isPrivate: false }), lockAccount(id));

    expect(holderError).toBeUndefined();
    expect(response.status).toBe(200);
    const [stored] = await db.select({ isPrivate: accounts.isPrivate }).from(accounts).where(eq(accounts.id, id));
    expect(stored.isPrivate).toBe(false);
    expect((await accountAudits(id)).rows.map((row) => row.action)).toEqual(["UPDATE"]);
  });

  it("refuses, without a deadlock, when the owner changes between the custody patch's owner read and its account lock", async () => {
    const id = randomUUID();
    const [previousOwner, newOwner] = [actors.get("admin")!.id, actors.get("owner")!.id];
    await db.insert(accounts).values({ id, householdId: a, name: "FIN13 owner change", type: "checking",
      currency: "ZMW", initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: previousOwner });

    const { response, tagWriterError } = await ownerChangeRace(id, newOwner);

    expect(tagWriterError).toBeUndefined();
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("CONFLICT");
    const [stored] = await db.select({ isPrivate: accounts.isPrivate, ownerUserId: accounts.ownerUserId })
      .from(accounts).where(eq(accounts.id, id));
    expect(stored).toEqual({ isPrivate: false, ownerUserId: newOwner });
    expect((await accountAudits(id)).rows).toEqual([]);
  });

  // Codex Astra P2: once the locked row is hidden from the patcher, the patch
  // answers 404, like every other request for a hidden account. A 409 would
  // confirm that the account exists and that its owner changed.
  it.each([
    ["private to the new owner", ", is_private = true", { isPrivate: true, deleted: false }],
    ["deleted", ", deleted_at = now()", { isPrivate: false, deleted: true }],
  ] as const)("answers 404, not 409, when the owner moves and the account becomes %s before the patch's account lock",
    async (_kind, alsoSet, expected) => {
      const id = randomUUID();
      const [previousOwner, newOwner] = [actors.get("admin")!.id, actors.get("owner")!.id];
      await db.insert(accounts).values({ id, householdId: a, name: "FIN13 hidden owner change", type: "checking",
        currency: "ZMW", initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: previousOwner });

      const { response, tagWriterError } = await ownerChangeRace(id, newOwner, alsoSet);

      expect(tagWriterError).toBeUndefined();
      expect(response.status).toBe(404);
      const [stored] = await db.select({ isPrivate: accounts.isPrivate, ownerUserId: accounts.ownerUserId, deletedAt: accounts.deletedAt })
        .from(accounts).where(eq(accounts.id, id));
      expect({ isPrivate: stored.isPrivate, ownerUserId: stored.ownerUserId, deleted: stored.deletedAt !== null })
        .toEqual({ ...expected, ownerUserId: newOwner });
      expect((await accountAudits(id)).rows).toEqual([]);
    });

  // Late readers: recurring pattern confirmation locks the account FOR SHARE;
  // scheduled processing and a budget alert lock it FOR UPDATE. Each then
  // share-locks the household.
  it.each(["SHARE", "UPDATE"] as const)(
    "does not deadlock a custody change with a reader that locks the account FOR %s, then the household FOR SHARE",
    async (mode) => {
      const id = await seedMemberPrivateAccount();
      const { response, holderError } = await race(
        [lockAccount(id, mode)], () => putAccount(id, { isPrivate: false }), lockHousehold("SHARE"));

      expect(holderError).toBeUndefined();
      expect(response.status).toBe(200);
      const [stored] = await db.select({ isPrivate: accounts.isPrivate }).from(accounts).where(eq(accounts.id, id));
      expect(stored.isPrivate).toBe(false);
      expect((await accountAudits(id)).rows.map((row) => row.action)).toEqual(["UPDATE"]);
    });

  it("does not deadlock a custody change with scheduled recurring processing of the same account", async () => {
    // A recurring expense may not overdraw an asset account
    // (assertAssetAccountCanApplyDelta), so the account covers the rule's 10.00.
    const id = await seedMemberPrivateAccount("100.00");
    const [funded] = await db.select({ balance: accounts.balance, isAsset: accounts.isAsset })
      .from(accounts).where(eq(accounts.id, id));
    expect(funded).toEqual({ balance: "100.00", isAsset: true });
    const asOfDate = utcDay(0);
    const ruleId = randomUUID();
    // Processing posts only a rule whose ZMW denomination is proven. Without
    // the receipt a manual creation writes, it takes its locks and then refuses
    // (recurringPostingMetadata), so the run would never post under the race.
    await db.transaction(async (tx) => {
      const [rule] = await tx.insert(recurringTransactions).values({ id: ruleId, householdId: a, accountId: id,
        name: "FIN13 processing", amount: "10.00", type: "expense", frequency: "monthly",
        startDate: utcDay(-3), nextDueDate: utcDay(-3) }).returning();
      await recordRecurringDenomination(tx, rule, "ZMW", memberId(), "manual_creation");
    });
    expect(await getVerifiedRecurringRuleCurrency(ruleId, a)).toBe("ZMW");

    const { response, result } = await processingRace(id, asOfDate);

    expect(result.errors).toEqual([]);
    expect(result.created).toBe(1);
    expect(response.status).toBe(200);
    const [stored] = await db.select({ isPrivate: accounts.isPrivate }).from(accounts).where(eq(accounts.id, id));
    expect(stored.isPrivate).toBe(false);
    const audits = await pool.query("SELECT action FROM audit_logs WHERE entity_type = 'account' AND entity_id = $1 AND user_id = $2",
      [id, memberId()]);
    expect(audits.rows.map((row) => row.action)).toEqual(["UPDATE"]);

    // Durable readback (Codex Astra P2): the run posted its one occurrence and
    // committed before the patch locked the account, so the patch's audit
    // before-state, read under its lock, already carries the posted balance.
    const posted = await pool.query<{ account_id: string; date: string; amount: string }>(
      "SELECT account_id, to_char(date, 'YYYY-MM-DD') AS date, amount FROM transactions WHERE recurring_transaction_id = $1", [ruleId]);
    expect(posted.rows).toEqual([{ account_id: id, date: utcDay(-3), amount: "10.00" }]);
    const [rule] = await db.select({ nextDueDate: recurringTransactions.nextDueDate })
      .from(recurringTransactions).where(eq(recurringTransactions.id, ruleId));
    expect(rule.nextDueDate > utcDay(-3)).toBe(true);
    const states = await pool.query<{ before: { isPrivate: boolean; balance: string }; after: { isPrivate: boolean; balance: string } }>(
      "SELECT details->'oldValue' AS before, details->'newValue' AS after FROM audit_logs WHERE entity_type = 'account' AND entity_id = $1 AND user_id = $2",
      [id, memberId()]);
    expect(states.rows).toEqual([{
      before: expect.objectContaining({ isPrivate: true, balance: "90.00" }),
      after: expect.objectContaining({ isPrivate: false, balance: "90.00" }),
    }]);
  }, 30_000);

  it("fails the processing barrier when the run neither queues on the household nor settles (Codex Astra P2)", async () => {
    const observer = await pool.connect();
    try {
      // The named waiter (the observer itself) waits on nothing, and nothing settles.
      const pid = await backendPid(observer);
      await expect(untilHouseholdWaitOrSettled(observer, pid, () => pid, () => false, 200))
        .rejects.toThrow("The reader neither queued on the household nor settled");
    } finally {
      observer.release();
    }
  });
});
