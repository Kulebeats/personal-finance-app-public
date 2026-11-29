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
 * waits on C's member row: 40P01. The last case plays that order.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts } from "@shared/schema";
import { db, pool } from "../../../db";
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
async function seedMemberPrivateAccount(): Promise<string> {
  const id = randomUUID();
  await db.insert(accounts).values({ id, householdId: a, name: "FIN13 member private", type: "checking",
    currency: "ZMW", initialBalance: "0.00", balance: "0.00", isPrivate: true, ownerUserId: memberId() });
  return id;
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
  const observer = await pool.connect();
  const holder = await pool.connect();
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

const lockHousehold = (mode: "UPDATE" | "NO KEY UPDATE"): Step =>
  [`SELECT id FROM households WHERE id = $1 FOR ${mode}`, [a]];
const lockMemberRow = (userId = memberId()): Step =>
  ["SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE", [a, userId]];
const lockAccount = (id: string): Step => ["SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [id]];

/**
 * Codex A12 order. The changer locks the account, so the custody patch reads
 * the owner and queues on the account. A tag write by `newOwner` then takes
 * what locks it can and queues too. The changer moves the owner to `newOwner`
 * and commits, and the custody patch, first in the queue, locks the account.
 */
async function ownerChangeRace(id: string, newOwner: string) {
  const observer = await pool.connect();
  const changer = await pool.connect();
  const tagWriter = await pool.connect();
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

    await changer.query("UPDATE accounts SET owner_user_id = $2 WHERE id = $1", [id, newOwner]);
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

  it("does not deadlock when the owner changes between the custody patch's owner read and its account lock", async () => {
    const id = randomUUID();
    const [previousOwner, newOwner] = [actors.get("admin")!.id, actors.get("owner")!.id];
    await db.insert(accounts).values({ id, householdId: a, name: "FIN13 owner change", type: "checking",
      currency: "ZMW", initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: previousOwner });

    const { response, tagWriterError } = await ownerChangeRace(id, newOwner);

    expect(tagWriterError).toBeUndefined();
    expect(response.status).toBe(200);
    const [stored] = await db.select({ isPrivate: accounts.isPrivate, ownerUserId: accounts.ownerUserId })
      .from(accounts).where(eq(accounts.id, id));
    expect(stored).toEqual({ isPrivate: false, ownerUserId: newOwner });
    expect((await accountAudits(id)).rows.map((row) => row.action)).toEqual(["UPDATE"]);
  });
});
