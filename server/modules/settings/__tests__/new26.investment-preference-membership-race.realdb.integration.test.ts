/**
 * NEW-26 (#40 follow-up): PUT /api/investments/notifications/preferences picks
 * the household before its transaction, so the save must re-read membership
 * under the lock that membership changes take, never trust the earlier pick.
 *
 * - Removed while waiting: removal holds the household row FOR UPDATE. The save
 *   waits behind it on the household, then finds the member gone. It must
 *   refuse with the typed 409 and write neither the preference nor an audit row
 *   into a household the user no longer belongs to.
 * - Save first, join waiting: a household-free save holds the per-user
 *   membership lock (householdMembershipLock.ts) from its membership read to its
 *   commit. The real invitation acceptance (POST /api/household/invite/accept)
 *   must queue on that lock, so it cannot commit in between and leave an
 *   unaudited write by a member.
 * - Join first, save waiting: when the real acceptance commits while a
 *   household-free save waits for the membership lock, the save's re-read finds
 *   the new membership and refuses with the typed 409, writing nothing.
 *
 * Real HTTP against real Postgres; each interleaving is forced with held locks
 * and checked through pg_locks / pg_blocking_pids, polled on the already-held
 * gate connection so polling never competes for a pool slot.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../../../db";
import {
  auditLogs, householdInvitations, householdMembers, households, userNotificationPreferences, users,
} from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";

const password = "SyntheticPreferenceRace123!";
const householdId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const loneId = randomUUID();
const type = "price_alert";
const MEMBERSHIP_LOCK_NAMESPACE = 0x686f7573; // householdMembershipLock.ts
const POLL_MS = 25;
const WAIT_MS = 10_000;
const HOUR_MS = 60 * 60 * 1000;
let app: Awaited<ReturnType<typeof getTestApp>>;
const cookies = new Map<string, string>();

const emailOf = (id: string) => `pref-race-${id}@example.test`;
const put = (userId: string) => request(app).put("/api/investments/notifications/preferences")
  .set("Cookie", cookies.get(userId)!).send({ notificationType: type, emailEnabled: false });
const accept = (inviteCode: string) => request(app).post("/api/household/invite/accept")
  .set("Cookie", cookies.get(loneId)!).send({ inviteCode });
const preferenceRows = (userId: string) => db.select().from(userNotificationPreferences)
  .where(and(eq(userNotificationPreferences.userId, userId), eq(userNotificationPreferences.notificationType, type)));
const preferenceAudits = (userId: string) => db.select().from(auditLogs)
  .where(and(eq(auditLogs.userId, userId), eq(auditLogs.entityType, "user")));

async function begin(): Promise<{ client: PoolClient; pid: number }> {
  const client = await pool.connect();
  await client.query("BEGIN");
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return { client, pid: rows[0].pid };
}

async function end(client: PoolClient, verb: "COMMIT" | "ROLLBACK"): Promise<void> {
  try { await client.query(verb); } finally { client.release(); }
}

/**
 * Backends waiting on `holderPid`; with `membershipOf`, only those queued for that user's
 * membership lock, matched by its exact advisory key (classid = namespace, objid =
 * hashtext(userId), objsubid 2 for the two-int4 form), not just by lock type.
 */
async function waitersOn(poller: PoolClient, holderPid: number, membershipOf?: string): Promise<number[]> {
  const { rows } = await poller.query<{ pid: number }>(
    `SELECT DISTINCT l.pid FROM pg_locks l
      WHERE NOT l.granted AND $1 = ANY(pg_blocking_pids(l.pid))
        AND ($2::text IS NULL OR (l.locktype = 'advisory' AND l.classid = $3::int4::oid
          AND l.objid = hashtext($2)::oid AND l.objsubid = 2))`,
    [holderPid, membershipOf ?? null, MEMBERSHIP_LOCK_NAMESPACE]);
  return rows.map((row) => row.pid);
}

/** Polls until `count` backends wait on `holderPid`; returns their pids. */
async function waitForWaiters(poller: PoolClient, holderPid: number, count: number, membershipOf?: string): Promise<number[]> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const pids = await waitersOn(poller, holderPid, membershipOf);
    if (pids.length >= count) return pids;
    if (Date.now() > deadline) throw new Error(`${pids.length} of ${count} backends queued behind ${holderPid}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function hasMembership(poller: PoolClient, userId: string): Promise<boolean> {
  const { rows } = await poller.query("SELECT 1 FROM household_members WHERE user_id = $1", [userId]);
  return rows.length > 0;
}

/** A pending member invitation addressed to the household-free user. */
async function inviteLone(): Promise<string> {
  const inviteCode = `new26-${randomUUID()}`;
  await db.insert(householdInvitations).values({
    householdId, email: emailOf(loneId), role: "member", inviteCode, invitedBy: ownerId,
    expiresAt: new Date(Date.now() + HOUR_MS),
  });
  return inviteCode;
}

async function signIn(id: string): Promise<void> {
  const email = emailOf(id);
  await db.insert(users).values({ id, email, username: `pref-race-${id}`, passwordHash: await hashPassword(password), emailVerified: true });
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  cookies.set(id, (login.headers["set-cookie"] as unknown as string[]).join("; "));
}

describe("NEW-26 investment preference save re-reads membership under the membership locks", () => {
  beforeAll(async () => {
    app = await getTestApp();
    await db.insert(households).values({ id: householdId, name: "Synthetic preference race", currency: "ZMW" });
    for (const id of [ownerId, memberId, loneId]) await signIn(id);
    await db.insert(householdMembers).values({ householdId, userId: ownerId, role: "owner" });
  }, 60000);

  beforeEach(async () => {
    await db.delete(userNotificationPreferences).where(inArray(userNotificationPreferences.userId, [memberId, loneId]));
    await db.delete(auditLogs).where(inArray(auditLogs.userId, [memberId, loneId]));
    await db.delete(householdInvitations).where(eq(householdInvitations.householdId, householdId));
    await db.delete(householdMembers).where(inArray(householdMembers.userId, [memberId, loneId]));
  });

  afterAll(async () => {
    const ids = [ownerId, memberId, loneId];
    for (const id of ids) await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [id]);
    await db.delete(auditLogs).where(inArray(auditLogs.userId, ids));
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(householdInvitations).where(eq(householdInvitations.householdId, householdId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    await db.delete(users).where(inArray(users.id, ids));
  });

  it("refuses with 409 and writes nothing when the member is removed while the save waits", async () => {
    await db.insert(householdMembers).values({ householdId, userId: memberId, role: "member" });
    // Removal's parent lock, held while the save is in flight.
    const removal = await begin();
    await removal.client.query("SELECT id FROM households WHERE id = $1 FOR UPDATE", [householdId]);
    const pending = put(memberId).then((res) => res);
    try {
      await waitForWaiters(removal.client, removal.pid, 1);
      await removal.client.query("DELETE FROM household_members WHERE household_id = $1 AND user_id = $2", [householdId, memberId]);
    } finally {
      await end(removal.client, "COMMIT");
    }
    const response = await pending;

    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({ code: "SESSION_CONTEXT_CHANGED" });
    expect(await preferenceRows(memberId)).toEqual([]);
    expect(await preferenceAudits(memberId)).toEqual([]);
  });

  it("keeps the real invitation acceptance waiting on a household-free save's membership lock", async () => {
    const inviteCode = await inviteLone();
    // Hold the user row so the save is provably in flight inside its transaction, holding the
    // membership lock. FOR NO KEY UPDATE blocks the save's users FOR UPDATE but not the
    // acceptance's foreign-key KEY SHARE, so the gate itself can never be what stops the join.
    const userGate = await begin();
    await userGate.client.query("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", [loneId]);
    const pendingSave = put(loneId).then((res) => res);
    let pendingAccept: Promise<request.Response> | undefined;
    let joinedWhileSaving = false;
    let acceptWaitsOnSave = false;
    try {
      const [savePid] = await waitForWaiters(userGate.client, userGate.pid, 1);
      pendingAccept = accept(inviteCode).then((res) => res);
      const deadline = Date.now() + WAIT_MS;
      while (Date.now() < deadline) {
        if (await hasMembership(userGate.client, loneId)) { joinedWhileSaving = true; break; }
        // The production acceptance's own backend, queued on the user's membership lock the save holds.
        if ((await waitersOn(userGate.client, savePid, loneId)).length > 0) { acceptWaitsOnSave = true; break; }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    } finally {
      await end(userGate.client, "ROLLBACK");
    }
    const saved = await pendingSave;
    const accepted = await pendingAccept;

    expect(joinedWhileSaving).toBe(false);
    expect(acceptWaitsOnSave).toBe(true);
    // The save was ordered before the join: a household-free write, audited with a null household
    // (owner ruling, 28 Nov 2026), never against the household joined just after.
    expect(saved.status).toBe(200);
    expect(await preferenceRows(loneId)).toHaveLength(1);
    expect(await preferenceAudits(loneId)).toMatchObject([{ action: "CREATE", householdId: null }]);
    expect(accepted?.status).toBe(200);
    const [membership] = await db.select().from(householdMembers).where(eq(householdMembers.userId, loneId));
    expect(membership?.householdId).toBe(householdId);
  });

  it("refuses with 409 and writes nothing when the real acceptance commits while a household-free save waits", async () => {
    const inviteCode = await inviteLone();
    // Hold the membership lock only to queue the acceptance ahead of the save (lock waits are
    // granted in arrival order). If production acceptance stopped taking that lock it would not
    // queue here at all, and the save would pick the new household and succeed: this fails then.
    const gate = await begin();
    await gate.client.query("SELECT pg_advisory_xact_lock($1::int4, hashtext($2))", [MEMBERSHIP_LOCK_NAMESPACE, loneId]);
    let pendingAccept: Promise<request.Response> | undefined;
    let pendingSave: Promise<request.Response> | undefined;
    try {
      pendingAccept = accept(inviteCode).then((res) => res);
      await waitForWaiters(gate.client, gate.pid, 1, loneId);
      // The save picks "no household" now, before its transaction, then queues behind the join.
      pendingSave = put(loneId).then((res) => res);
      await waitForWaiters(gate.client, gate.pid, 2, loneId);
      expect(await hasMembership(gate.client, loneId)).toBe(false);
    } finally {
      await end(gate.client, "COMMIT");
    }
    const accepted = await pendingAccept;
    const saved = await pendingSave;

    expect(accepted?.status).toBe(200);
    expect(saved?.status).toBe(409);
    expect(saved?.body.error).toMatchObject({ code: "SESSION_CONTEXT_CHANGED" });
    expect(await preferenceRows(loneId)).toEqual([]);
    expect(await preferenceAudits(loneId)).toEqual([]);
  });

  it("still saves and audits an unchallenged member's preference in the household", async () => {
    await db.insert(householdMembers).values({ householdId, userId: memberId, role: "member" });
    const response = await put(memberId);
    expect(response.status).toBe(200);
    expect(await preferenceRows(memberId)).toHaveLength(1);
    const audits = await preferenceAudits(memberId);
    expect(audits).toHaveLength(1);
    expect(audits[0].householdId).toBe(householdId);
  });
});
