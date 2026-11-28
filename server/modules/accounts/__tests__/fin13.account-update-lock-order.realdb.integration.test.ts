/**
 * FIN-13 follow-up: an audited account update locks the household before the
 * account — REAL DB, REAL HTTP.
 *
 * Before: updateAccountAudited (AccountAuditedWrites.ts) locked the account
 * row first. Its audit insert then key-shares the household through the
 * audit_logs foreign key (and a custody change key-shares it in
 * lockAccountCustody). A writer that locks the household FOR UPDATE and then
 * the account, as member removal and leaving do (ownership.service.ts), waits
 * on the account while the update waits on the household: a deadlock, and
 * Postgres aborts one of the two. Settings and delete already lock the
 * household first.
 *
 * The holder plays that household-first writer on its own connection. It
 * holds no users row, and it commits before the test awaits the response
 * (the session store locks users when the response ends).
 */
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const RENAMED = "FIN13 lock order renamed";

const updateShared = () => request(app).put(`/api/accounts/${ids.sharedAccount}`)
  .set("Cookie", actors.get("member")!.cookie)
  .set("X-Capital-Subject", actors.get("member")!.id).set("X-Capital-Household", a)
  .send({ name: RENAMED });

const accountAudits = () => pool.query(
  "SELECT action FROM audit_logs WHERE entity_type = 'account' AND entity_id = $1", [ids.sharedAccount]);

/** Resolves once another backend is waiting on a lock held by `holderPid`. */
async function waitUntilBlockedBy(holderPid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid]);
    if (rowCount) return;
    if (Date.now() > deadline) throw new Error("The account update never queued behind the household lock");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("FIN-13 audited account update lock order — real DB", () => {
  beforeAll(async () => { await start(); }, 30_000);
  beforeEach(async () => { await reset(); });
  afterAll(async () => { await stop(); });

  it("does not deadlock with a writer that locks the household, then the account", async () => {
    const holder = await pool.connect();
    let updating: Promise<Awaited<ReturnType<typeof updateShared>>> | undefined;
    let holderError: unknown;
    try {
      await holder.query("BEGIN");
      await holder.query("SET LOCAL lock_timeout = '5s'");
      await holder.query("SELECT id FROM households WHERE id = $1 FOR UPDATE", [a]);
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      updating = Promise.resolve(updateShared());
      await waitUntilBlockedBy(pid);

      // With the account already locked by the update this is a 40P01 on one side.
      await holder.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [ids.sharedAccount])
        .catch((error: unknown) => { holderError = error; });
      await holder.query(holderError ? "ROLLBACK" : "COMMIT");
    } catch (error) {
      await holder.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      holder.release();
      await updating?.catch(() => undefined);
    }

    expect(holderError).toBeUndefined();
    expect((await updating!).status).toBe(200);
    const [stored] = await db.select({ name: accounts.name }).from(accounts).where(eq(accounts.id, ids.sharedAccount));
    expect(stored.name).toBe(RENAMED);
    expect((await accountAudits()).rows.map((row) => row.action)).toEqual(["UPDATE"]);
  });
});
