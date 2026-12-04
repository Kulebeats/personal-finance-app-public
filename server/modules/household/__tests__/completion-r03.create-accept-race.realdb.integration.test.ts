import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { PoolClient } from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import {
  auditLogs, categories, categoryGroups, householdInvitations, householdMembers, householdPreferences,
  households, outboxEvents, securityAuditLogs, tags, users,
} from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { DEFAULT_CATEGORIES, DEFAULT_CATEGORY_GROUPS } from "../../../config/defaultCategories";
import { db, pool } from "../../../db";
import { verifyDatabaseTarget } from "../../../testing/test-target.mjs";

vi.mock("../../../services/emailService", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../services/emailService")>(),
  sendEmail: vi.fn().mockResolvedValue(true),
}));

const MEMBERSHIP_NAMESPACE = 0x686f7573; // householdMembershipLock.ts, the two-int4 key.
const QUEUE_MS = 5_000;
const GATE_QUERY_MS = 4_000;
const HTTP_TIMEOUT = { response: 25_000, deadline: 30_000 };
const DEFAULT_TAGS = ["Business", "Personal", "Recurring", "Reimbursable", "Review", "Shared", "Tax Deductible", "Urgent"];
const HOUSEHOLD_PATH = "/api/household";

type App = Awaited<ReturnType<typeof getTestApp>>;
type Operation = "create" | "accept";
type Fixture = ReturnType<typeof identifyFixture>;
type Outcome = PromiseSettledResult<request.Response>;

function identifyFixture(runId: string) {
  const ownerId = randomUUID();
  const userId = randomUUID();
  return {
    ownerId, userId, invitedId: randomUUID(),
    ownerEmail: `ah06-owner-${ownerId}@example.invalid`, email: `ah06-joiner-${userId}@example.invalid`,
    proposedName: `AH-06 ${runId} candidate ${userId}`,
  };
}

async function seedFixture(fixture: Fixture, password: string) {
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    await tx.insert(users).values([
      { id: fixture.ownerId, email: fixture.ownerEmail, username: `ah06-${fixture.ownerId}`, passwordHash, emailVerified: true },
      { id: fixture.userId, email: fixture.email, username: `ah06-${fixture.userId}`, passwordHash, emailVerified: true },
    ]);
    await tx.insert(households).values({ id: fixture.invitedId, name: `AH-06 invited ${fixture.invitedId}`, currency: "ZMW" });
    await tx.insert(householdMembers).values({ householdId: fixture.invitedId, userId: fixture.ownerId, role: "owner" });
    const [group] = await tx.insert(categoryGroups).values({ householdId: fixture.invitedId,
      name: "Existing invite household group", type: "expenses", displayOrder: 0 }).returning({ id: categoryGroups.id });
    await tx.insert(categories).values({ householdId: fixture.invitedId, groupId: group.id,
      name: "Existing invite household category", displayOrder: 0 });
    await tx.insert(tags).values({ householdId: fixture.invitedId, name: "Existing invite household tag" });
  });
}

async function signIn(app: App, id: string, email: string, password: string) {
  const login = await request(app).post("/api/auth/login").timeout(HTTP_TIMEOUT).send({ email, password }).expect(200);
  const cookies: unknown = login.headers["set-cookie"];
  if (!Array.isArray(cookies) || !cookies.length) throw new Error("Expected a signed fixture session");
  return { Cookie: cookies.map((cookie: string) => cookie.split(";", 1)[0]).join("; "), "X-Capital-Subject": id };
}

function withinDeadline<T>(pending: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), timeoutMs);
  });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

function raiseFailures(failures: unknown[], description: string) {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, description, { cause: failures[0] });
}

async function waitForQueue(gate: PoolClient, database: string, userId: string, holder: number,
  requests: Outcome[], firstPid?: number): Promise<number> {
  const deadline = Date.now() + QUEUE_MS;
  while (Date.now() < deadline) {
    if (requests.length) throw new Error("A signed operation settled before the advisory queue was established");
    const { rows } = await withinDeadline(gate.query<{ pid: number; granted: boolean; blockers: number[] }>(`
      SELECT l.pid, l.granted, pg_blocking_pids(l.pid) AS blockers
      FROM pg_locks l WHERE l.locktype='advisory' AND l.mode='ExclusiveLock' AND l.objsubid=2
        AND l.classid=$1::int4::oid AND l.objid=hashtext($2)::oid
        AND l.database=(SELECT oid FROM pg_database WHERE datname=$3 AND datname=current_database())
    `, [MEMBERSHIP_NAMESPACE, userId, database]), deadline - Date.now(), "observe the exact membership key");
    const holders = rows.filter((row) => row.granted);
    const waiters = rows.filter((row) => !row.granted);
    const first = firstPid === undefined ? waiters[0] : waiters.find((row) => row.pid === firstPid);
    const second = firstPid === undefined ? undefined : waiters.find((row) => row.pid !== firstPid);
    if (holders.length === 1 && holders[0].pid === holder && first?.blockers.includes(holder) &&
      (firstPid === undefined ? waiters.length === 1 : waiters.length === 2 && second?.blockers.includes(firstPid))) {
      return first.pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Did not observe ${firstPid === undefined ? "the first waiter" : "the ordered two-waiter chain"} on the membership key`);
}

async function runOrderedRace(database: string, userId: string, first: Operation,
  issue: (operation: Operation) => request.Test) {
  const gate = await pool.connect();
  const pending: Promise<Outcome>[] = [];
  const finished: Outcome[] = [];
  const failures: unknown[] = [];
  const start = (operation: Operation) => {
    const record = (outcome: Outcome) => { finished.push(outcome); return outcome; };
    pending.push(Promise.resolve(issue(operation)).then(
      (value) => record({ status: "fulfilled", value }), (reason: unknown) => record({ status: "rejected", reason }),
    ));
  };
  try {
    await withinDeadline(gate.query("BEGIN"), GATE_QUERY_MS, "begin the membership barrier");
    await withinDeadline(gate.query("SET LOCAL statement_timeout = '4s'"), GATE_QUERY_MS, "bound barrier statements");
    const { rows: [holder] } = await withinDeadline(gate.query<{ pid: number; database: string }>(`
      SELECT pg_backend_pid() AS pid, current_database() AS database,
        pg_advisory_xact_lock($1::int4, hashtext($2))
    `, [MEMBERSHIP_NAMESPACE, userId]), GATE_QUERY_MS, "take the membership advisory lock");
    expect(holder.database).toBe(database);
    start(first);
    const firstPid = await waitForQueue(gate, database, userId, holder.pid, finished);
    start(first === "create" ? "accept" : "create");
    await waitForQueue(gate, database, userId, holder.pid, finished, firstPid);
  } catch (error) {
    failures.push(error);
  } finally {
    let rolledBack = false;
    try {
      await withinDeadline(gate.query("ROLLBACK"), GATE_QUERY_MS, "release the membership barrier");
      rolledBack = true;
    } catch (error) {
      failures.push(error);
    } finally {
      try { gate.release(!rolledBack); } catch (error) { failures.push(error); }
    }
  }
  const responses: request.Response[] = [];
  for (const outcome of await Promise.all(pending)) {
    if (outcome.status === "fulfilled") responses.push(outcome.value);
    else failures.push(outcome.reason);
  }
  raiseFailures(failures, "Could not observe and settle the signed membership race");
  expect(responses).toHaveLength(2);
  return responses;
}

async function defaultsOf(householdId: string) {
  const groups = await db.select().from(categoryGroups).where(eq(categoryGroups.householdId, householdId))
    .orderBy(categoryGroups.displayOrder, categoryGroups.id);
  const children = await db.select().from(categories).where(eq(categories.householdId, householdId))
    .orderBy(categories.displayOrder, categories.id);
  const householdTags = await db.select().from(tags).where(eq(tags.householdId, householdId)).orderBy(tags.id);
  const preferences = await db.select().from(householdPreferences).where(eq(householdPreferences.householdId, householdId));
  return { groups, children, householdTags, preferences };
}

async function removeFixture(fixture: Fixture) {
  const ids = [fixture.userId, fixture.ownerId];
  const householdIds = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
    // Drain a late transaction in the same parent-then-user order as the accept route.
    await tx.select({ id: households.id }).from(households).where(eq(households.id, fixture.invitedId)).for("update");
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MEMBERSHIP_NAMESPACE}::int4, hashtext(${fixture.userId}))`);
    const proposed = await tx.select({ id: households.id }).from(households).where(eq(households.name, fixture.proposedName));
    const owned = [fixture.invitedId, ...proposed.map(({ id }) => id)];
    await tx.delete(outboxEvents).where(or(inArray(outboxEvents.householdId, owned), inArray(outboxEvents.aggregateId, ids)));
    await tx.delete(auditLogs).where(or(inArray(auditLogs.householdId, owned), inArray(auditLogs.userId, ids)));
    await tx.delete(securityAuditLogs).where(or(inArray(securityAuditLogs.userId, ids), inArray(securityAuditLogs.targetUserId, ids)));
    await tx.execute(sql`DELETE FROM "session" WHERE sess->>'userId' IN (${fixture.userId}, ${fixture.ownerId})
      OR sess->>'mfaPendingUserId' IN (${fixture.userId}, ${fixture.ownerId})`);
    await tx.delete(households).where(inArray(households.id, owned));
    await tx.delete(users).where(inArray(users.id, ids));
    return owned;
  });
  const { rows: [residue] } = await pool.query<{ has_residue: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM households WHERE id=ANY($1::uuid[]) OR name=$3
      UNION ALL SELECT 1 FROM users WHERE id=ANY($2::uuid[])
      UNION ALL SELECT 1 FROM household_members WHERE household_id=ANY($1::uuid[]) OR user_id=ANY($2::uuid[])
      UNION ALL SELECT 1 FROM household_invitations WHERE household_id=ANY($1::uuid[])
      UNION ALL SELECT 1 FROM household_preferences WHERE household_id=ANY($1::uuid[])
      UNION ALL SELECT 1 FROM category_groups WHERE household_id=ANY($1::uuid[])
      UNION ALL SELECT 1 FROM categories WHERE household_id=ANY($1::uuid[])
      UNION ALL SELECT 1 FROM tags WHERE household_id=ANY($1::uuid[])
      UNION ALL SELECT 1 FROM audit_logs WHERE household_id=ANY($1::uuid[]) OR user_id=ANY($2::uuid[])
      UNION ALL SELECT 1 FROM security_audit_logs WHERE user_id=ANY($2::uuid[]) OR target_user_id=ANY($2::uuid[])
      UNION ALL SELECT 1 FROM outbox_events WHERE household_id=ANY($1::uuid[]) OR aggregate_id=ANY($2::uuid[])
      UNION ALL SELECT 1 FROM user_sessions WHERE user_id=ANY($2::uuid[])
      UNION ALL SELECT 1 FROM "session" WHERE sess->>'userId'=ANY($4::text[]) OR sess->>'mfaPendingUserId'=ANY($4::text[])
    ) AS has_residue`, [householdIds, ids, fixture.proposedName, ids]);
  expect(residue.has_residue).toBe(false);
}

it.each(["create", "accept"] as const)("AH-06 commits exactly one household membership when signed %s queues first", async (first) => {
  const target = await verifyDatabaseTarget();
  const fixture = identifyFixture(target.runId);
  const failures: unknown[] = [];
  try {
    const app = await getTestApp();
    const password = `Synthetic!9-${randomUUID()}`;
    await seedFixture(fixture, password);
    const owner = await signIn(app, fixture.ownerId, fixture.ownerEmail, password);
    const joiner = await signIn(app, fixture.userId, fixture.email, password);
    const membership = () => db.select({ householdId: householdMembers.householdId, role: householdMembers.role })
      .from(householdMembers).where(eq(householdMembers.userId, fixture.userId));
    const proposed = () => db.select().from(households).where(eq(households.name, fixture.proposedName));
    expect(await membership()).toEqual([]);
    expect(await proposed()).toEqual([]);
    const householdFree = await request(app).get(`${HOUSEHOLD_PATH}/general`).set(joiner).timeout(HTTP_TIMEOUT).expect(404);
    expect(householdFree.body.error.code).toBe("HOUSEHOLD_NOT_FOUND");

    const invited = await request(app).post(`${HOUSEHOLD_PATH}/invite`).timeout(HTTP_TIMEOUT)
      .set({ ...owner, "X-Capital-Household": fixture.invitedId }).send({ email: fixture.email, role: "member" }).expect(201);
    const invitation = async () => {
      const rows = await db.select().from(householdInvitations).where(and(
        eq(householdInvitations.householdId, fixture.invitedId), eq(householdInvitations.email, fixture.email),
      ));
      // Keep the bearer code out of values that can appear in assertion diffs.
      return rows.map(({ inviteCode, ...snapshot }) => ({ inviteCode, snapshot }));
    };
    const originals = await invitation();
    expect(originals.map(({ snapshot }) => snapshot)).toEqual([{
      id: expect.any(String), householdId: fixture.invitedId, email: fixture.email, role: "member",
      invitedBy: fixture.ownerId, acceptedAt: null, acceptedBy: null, expiresAt: expect.any(Date), createdAt: expect.any(Date),
    }]);
    const [{ inviteCode, snapshot: original }] = originals;
    expect(original.id === invited.body.data.invitation.id).toBe(true);
    const existingTree = await defaultsOf(fixture.invitedId);
    expect(existingTree.groups).toHaveLength(1);
    expect(existingTree.children).toHaveLength(1);
    expect(existingTree.householdTags).toHaveLength(1);
    expect(await membership()).toEqual([]);

    const [won, lost] = await runOrderedRace(target.database, fixture.userId, first, (operation) =>
      operation === "create"
        ? request(app).post(HOUSEHOLD_PATH).set(joiner).timeout(HTTP_TIMEOUT).send({ name: fixture.proposedName, currency: "USD" })
        : request(app).post(`${HOUSEHOLD_PATH}/invite/accept`).set(joiner).timeout(HTTP_TIMEOUT).send({ inviteCode }),
    );
    expect(lost.status).toBe(409);
    expect(lost.body).toMatchObject({ success: false, error: { code: "CONFLICT", message: first === "create"
      ? "You are already a member of another household. Leave that household first to join a new one."
      : "User already has a household" } });

    // Creation audits after commit, whereas acceptance audits in its transaction.
    // Both reads here run after both HTTP responses have completed.
    const audits = await db.select({ householdId: auditLogs.householdId, userId: auditLogs.userId,
      action: auditLogs.action, entityType: auditLogs.entityType, entityId: auditLogs.entityId, details: auditLogs.details })
      .from(auditLogs).where(and(eq(auditLogs.userId, fixture.userId), eq(auditLogs.action, "CREATE"),
        inArray(auditLogs.entityType, ["household_preferences", "household_member"])));
    expect(await defaultsOf(fixture.invitedId)).toEqual(existingTree);
    const invitedMembers = await db.select({ userId: householdMembers.userId, role: householdMembers.role })
      .from(householdMembers).where(eq(householdMembers.householdId, fixture.invitedId));
    const invitedOwner = { userId: fixture.ownerId, role: "owner" };
    const invitationsAfter = await invitation();
    const invitationSnapshots = invitationsAfter.map(({ snapshot }) => snapshot);
    expect(invitationSnapshots).toHaveLength(1);
    expect(invitationsAfter[0].inviteCode === inviteCode).toBe(true);
    if (first === "create") {
      expect(won.status).toBe(201);
      const homes = await proposed();
      expect(homes).toMatchObject([{ id: won.body.data.household.id, name: fixture.proposedName, currency: "USD" }]);
      const [{ id }] = homes;
      expect(await membership()).toEqual([{ householdId: id, role: "owner" }]);
      expect(invitedMembers).toEqual([invitedOwner]);
      expect(invitationSnapshots).toEqual([original]);
      const tree = await defaultsOf(id);
      expect(tree.householdTags.map((tag) => tag.name).sort()).toEqual(DEFAULT_TAGS);
      expect(tree.groups).toMatchObject(DEFAULT_CATEGORY_GROUPS);
      const groupNames = new Map(tree.groups.map(({ id: groupId, name }) => [groupId, name]));
      expect(tree.children.map((row) => ({ name: row.name, group: row.groupId && groupNames.get(row.groupId), icon: row.icon })))
        .toEqual(DEFAULT_CATEGORIES.map(({ name, group, icon }) => ({ name, group, icon: icon || null })));
      expect(audits).toEqual([{ householdId: id, userId: fixture.userId, action: "CREATE", entityType: "household_preferences",
        entityId: id, details: { newValue: { name: fixture.proposedName, currency: "USD" } } }]);
    } else {
      expect(won.status).toBe(200);
      expect(won.body).toMatchObject({ success: true, data: { accepted: true, household: { id: fixture.invitedId }, role: "member" } });
      expect(await membership()).toEqual([{ householdId: fixture.invitedId, role: "member" }]);
      expect(invitedMembers).toHaveLength(2);
      expect(invitedMembers).toEqual(expect.arrayContaining([invitedOwner, { userId: fixture.userId, role: "member" }]));
      expect(await proposed()).toEqual([]);
      expect(invitationSnapshots).toEqual([{ ...original, acceptedAt: expect.any(Date), acceptedBy: fixture.userId }]);
      expect(audits).toEqual([{ householdId: fixture.invitedId, userId: fixture.userId, action: "CREATE", entityType: "household_member",
        entityId: fixture.userId, details: { invitationId: original.id, email: fixture.email, role: "member", invitedBy: fixture.ownerId } }]);
    }
  } catch (error) {
    failures.push(error);
  } finally {
    try { await removeFixture(fixture); } catch (error) { failures.push(error); }
  }
  raiseFailures(failures, "AH-06 witness or fixture cleanup failed");
}, 90_000);
