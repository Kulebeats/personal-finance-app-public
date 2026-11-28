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
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

type Step = readonly [sql: string, params: unknown[]];

const memberId = () => actors.get("member")!.id;
const putAccount = (id: string, body: Record<string, unknown>) => request(app).put(`/api/accounts/${id}`)
  .set("Cookie", actors.get("member")!.cookie)
  .set("X-Capital-Subject", memberId()).set("X-Capital-Household", a)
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

/** Resolves once another backend is waiting on a lock held by `holderPid`. */
async function waitUntilBlockedBy(holderPid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid]);
    if (rowCount) return;
    if (Date.now() > deadline) throw new Error("The account update never queued behind the holder's locks");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Takes `first` on a holder connection, starts the request, waits until it
 * queues behind the holder, then takes `then` (the account) and commits. A
 * deadlock shows as `holderError` or as a failed response.
 */
async function race<T>(first: Step[], send: () => PromiseLike<T>, then: Step): Promise<{ response: T; holderError: unknown }> {
  const holder = await pool.connect();
  let pending: Promise<T> | undefined;
  let holderError: unknown;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    for (const [sql, params] of first) await holder.query(sql, params);
    const { rows: [{ pid }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    pending = Promise.resolve(send());
    await waitUntilBlockedBy(pid);
    await holder.query(...then).catch((error: unknown) => { holderError = error; });
    await holder.query(holderError ? "ROLLBACK" : "COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    await pending?.catch(() => undefined);
  }
  return { response: await pending!, holderError };
}

const lockHousehold = (mode: "UPDATE" | "NO KEY UPDATE"): Step =>
  [`SELECT id FROM households WHERE id = $1 FOR ${mode}`, [a]];
const lockMemberRow = (): Step =>
  ["SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE", [a, memberId()]];
const lockAccount = (id: string): Step => ["SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [id]];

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

  // Tag write: household FOR NO KEY UPDATE (no conflict with a key share), member rows, then the account.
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
});
