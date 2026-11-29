/**
 * AH-05 (#44 review follow-ups): invitation create and revoke are atomic with
 * their audit rows — REAL DB, REAL HTTP.
 *
 * Before: the create and revoke audit rows were written after the write had
 * committed, so a failed audit left an unaudited invitation (or an unaudited
 * revoke). The expired invitation a re-invite replaces was deleted with no
 * audit row. Revoke ran with no transaction and no lock: it read the row,
 * then deleted it, so an acceptance committing in between was deleted as if
 * it had been revoked. And the revoke log line carried the invitee's full
 * address.
 *
 * The role check ran in the controller, before any lock. An admin removed or
 * demoted while their create or revoke waited on the household lock still
 * wrote; both now re-read the actor's membership under that lock.
 */
import { randomUUID } from "node:crypto";
import { format } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { PoolClient as Holder } from "pg";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, householdInvitations, householdMembers, households, users } from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { businessAuditService } from "../../../services/BusinessAuditService";
import { logger } from "../../../utils/logger";

const DAY_MS = 24 * 60 * 60 * 1000;
const householdId = randomUUID();
const stamp = randomUUID().slice(0, 8);
const password = "SyntheticInviteAtomic123!";
const guest = `atomic-guest-${stamp}@example.test`;
const owner = { id: randomUUID(), email: `atomic-owner-${stamp}@example.test`, cookie: "" };
const admin = { id: randomUUID(), email: `atomic-admin-${stamp}@example.test`, cookie: "" };
let app: Awaited<ReturnType<typeof getTestApp>>;

const invite = (email: string, actor = owner) =>
  request(app).post("/api/household/invite").set("Cookie", actor.cookie).send({ email, role: "member" });
const revoke = (inviteId: string, actor = owner) =>
  request(app).delete(`/api/household/invitations/${inviteId}`).set("Cookie", actor.cookie);
const invitationRows = () =>
  db.select().from(householdInvitations).where(eq(householdInvitations.householdId, householdId));
const invitationAudit = (action: "CREATE" | "DELETE") =>
  db.select().from(auditLogs).where(and(
    eq(auditLogs.householdId, householdId),
    eq(auditLogs.entityType, "household_invitation"),
    eq(auditLogs.action, action),
  ));

async function seedInvitation(expiresInMs: number) {
  const [row] = await db.insert(householdInvitations).values({
    householdId, email: guest, role: "member", inviteCode: randomUUID().replace(/-/g, ""),
    invitedBy: owner.id, expiresAt: new Date(Date.now() + expiresInMs),
  }).returning();
  return row;
}

/** Resolves once another backend is waiting on a lock held by `holderPid`. */
async function waitUntilBlockedBy(holderPid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid]);
    if (rowCount) return;
    if (Date.now() > deadline) throw new Error("The request never queued behind the held locks");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Holds the household row FOR UPDATE (plus whatever `lockMore` takes), starts
 * the request, waits until it queues behind those locks, runs `whileWaiting`
 * on the holder and commits. Resolves to the request's response.
 */
async function behindHouseholdLock<T>(
  start: () => PromiseLike<T>,
  whileWaiting: (holder: Holder) => Promise<unknown>,
  lockMore: (holder: Holder) => Promise<unknown> = async () => undefined,
): Promise<T> {
  const holder = await pool.connect();
  let pending: Promise<T> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT id FROM households WHERE id = $1 FOR UPDATE", [householdId]);
    await lockMore(holder);
    const { rows: [{ pid }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    pending = Promise.resolve(start());
    await waitUntilBlockedBy(pid);
    await whileWaiting(holder);
    await holder.query("COMMIT");
  } catch (error) {
    await holder.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    holder.release();
    await pending?.catch(() => undefined);
  }
  return pending!;
}

describe("AH-05 invitation writes and their audit rows — real DB", () => {
  beforeAll(async () => {
    app = await getTestApp();
    await db.insert(households).values({ id: householdId, name: "Synthetic atomic invites" });
    const passwordHash = await hashPassword(password);
    await db.insert(users).values([
      { id: owner.id, email: owner.email, username: `atomic-${stamp}`, passwordHash, emailVerified: true },
      { id: admin.id, email: admin.email, username: `atomic-admin-${stamp}`, passwordHash, emailVerified: true },
    ]);
    for (const actor of [owner, admin]) {
      const login = await request(app).post("/api/auth/login").send({ email: actor.email, password }).expect(200);
      actor.cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
    }
  }, 30000);

  beforeEach(async () => {
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(householdInvitations).where(eq(householdInvitations.householdId, householdId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.insert(householdMembers).values([
      { householdId, userId: owner.id, role: "owner" },
      { householdId, userId: admin.id, role: "admin" },
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    await db.delete(auditLogs).where(inArray(auditLogs.userId, [owner.id, admin.id]));
    await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = ANY($1)', [[owner.id, admin.id]]);
    await db.delete(users).where(inArray(users.id, [owner.id, admin.id]));
  });

  it("writes the create audit in the invitation's transaction and stores nothing when it fails", async () => {
    vi.spyOn(businessAuditService, "logCreate").mockRejectedValueOnce(new Error("synthetic audit outage"));

    const response = await invite(guest);

    expect(response.status).toBe(500);
    expect(await invitationRows()).toHaveLength(0);
  });

  it("audits the expired invitation a re-invite replaces", async () => {
    const expired = await seedInvitation(-DAY_MS);

    await invite(guest).expect(201);

    const deletes = await invitationAudit("DELETE");
    expect(deletes.map((row) => row.entityId)).toEqual([expired.id]);
    expect(deletes[0].userId).toBe(owner.id);
    expect(await invitationAudit("CREATE")).toHaveLength(1);
  });

  it("writes the revoke audit in the revoke's transaction and keeps the invitation when it fails", async () => {
    const pending = await seedInvitation(7 * DAY_MS);
    vi.spyOn(businessAuditService, "logDelete").mockRejectedValueOnce(new Error("synthetic audit outage"));

    const response = await revoke(pending.id);

    expect(response.status).toBe(500);
    expect((await invitationRows()).map((row) => row.id)).toEqual([pending.id]);
  });

  it("refuses to revoke an invitation that an acceptance commits while the revoke waits", async () => {
    const pending = await seedInvitation(7 * DAY_MS);
    // Acceptance locks the household, then the invitation (invitations.accept.ts).
    const response = await behindHouseholdLock(
      () => revoke(pending.id),
      (holder) => holder.query(
        "UPDATE household_invitations SET accepted_at = now(), accepted_by = $2 WHERE id = $1", [pending.id, owner.id]),
      (holder) => holder.query("SELECT id FROM household_invitations WHERE id = $1 FOR UPDATE", [pending.id]),
    );

    expect(response.status).toBe(409);
    const rows = await invitationRows();
    expect(rows.map((row) => ({ id: row.id, acceptedBy: row.acceptedBy })))
      .toEqual([{ id: pending.id, acceptedBy: owner.id }]);
    expect(await invitationAudit("DELETE")).toHaveLength(0);
  });

  it("refuses an invite from an admin removed while the invite waits on the household lock", async () => {
    const response = await behindHouseholdLock(
      () => invite(guest, admin),
      (holder) => holder.query(
        "DELETE FROM household_members WHERE household_id = $1 AND user_id = $2", [householdId, admin.id]),
    );

    expect(response.status).toBe(403);
    expect(await invitationRows()).toHaveLength(0);
    expect(await invitationAudit("CREATE")).toHaveLength(0);
  });

  it("refuses a revoke from an admin demoted while the revoke waits on the household lock", async () => {
    const pending = await seedInvitation(7 * DAY_MS);

    const response = await behindHouseholdLock(
      () => revoke(pending.id, admin),
      (holder) => holder.query(
        "UPDATE household_members SET role = 'member' WHERE household_id = $1 AND user_id = $2", [householdId, admin.id]),
    );

    expect(response.status).toBe(403);
    expect((await invitationRows()).map((row) => row.id)).toEqual([pending.id]);
    expect(await invitationAudit("DELETE")).toHaveLength(0);
  });

  it("never logs the invitee's full address when revoking", async () => {
    const pending = await seedInvitation(7 * DAY_MS);
    const info = vi.spyOn(logger, "info");

    await revoke(pending.id).expect(204);

    expect(JSON.stringify(info.mock.calls)).not.toContain(guest);
    expect(await invitationAudit("DELETE")).toHaveLength(1);
  });

  it("never writes the invitee's address to the log on re-invite, resend or revoke", async () => {
    // What reaches the console sink, every argument formatted as it would print, at every level.
    const sinks = (["log", "info", "warn", "error", "debug"] as const)
      .map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const emitted = () => sinks.flatMap((sink) => sink.mock.calls.map((args) => format(...args))).join("\n");
    await seedInvitation(-DAY_MS);

    const created = await invite(guest).expect(201);
    const invitationId: string = created.body.data.invitation.id;
    await request(app).post(`/api/household/invitations/${invitationId}/resend`).set("Cookie", owner.cookie).expect(200);
    await revoke(invitationId).expect(204);

    const output = emitted();
    expect(output).toContain("Invitation created");
    expect(output).toContain("Invitation resent");
    expect(output).toContain("Invitation cancelled");
    expect(output.toLowerCase()).not.toContain(guest.toLowerCase());
    expect(output).not.toContain(`atomic-guest-${stamp}`);
    // The replaced expired invitation is still audited exactly once, alongside the new one's create and revoke.
    expect(await invitationAudit("DELETE")).toHaveLength(2);
    expect(await invitationAudit("CREATE")).toHaveLength(1);
  });
});
