/**
 * OPS-003 (R14.3): the outbox has no row in the job journal, so a security
 * e-mail that failed for good showed nowhere. GET /api/admin/jobs now counts
 * what is due, undeliverable, unresolved or stalled. Real HTTP and Postgres.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { householdMembers, households, outboxEvents, systemRoles, userSystemRoles, users, type InsertOutboxEvent } from "@shared/schema";
import { db, pool } from "../../db";
import { hashPassword } from "../../auth";
import { getTestApp } from "../../__tests__/fixtures";

const password = "SyntheticOutboxHealth123!";
const PATH = "/api/admin/jobs";
const MINUTE_MS = 60_000;
const YEAR_MS = 365 * 24 * 60 * MINUTE_MS;
const householdId = randomUUID();
const recipient = `outbox-health-${randomUUID()}@example.invalid`;
const ago = (ms: number) => new Date(Date.now() - ms);
const actors = new Map<"admin" | "plain", { id: string; cookie: string }>();
const eventIds: string[] = [];
let app: Awaited<ReturnType<typeof getTestApp>>;

async function queue(...rows: Partial<InsertOutboxEvent>[]) {
  const created = await db.insert(outboxEvents).values(rows.map(row => ({
    eventType: "security.notice.requested", aggregateType: "security_audit", aggregateId: randomUUID(),
    payload: { version: 1, channel: "email", recipient }, ...row,
  }))).returning({ id: outboxEvents.id });
  eventIds.push(...created.map(({ id }) => id));
}

async function readOutbox() {
  const response = await request(app).get(PATH).set("Cookie", actors.get("admin")!.cookie).expect(200);
  expect(response.body.data.jobs.length).toBeGreaterThan(0);
  expect(JSON.stringify(response.body)).not.toContain(recipient);
  return response.body.data.outbox;
}

describe("OPS-003 operator view of the outbox", () => {
  beforeAll(async () => {
    app = await getTestApp();
    await db.insert(households).values({ id: householdId, name: "Synthetic outbox health household" });
    await db.insert(systemRoles).values({ name: "super_admin" }).onConflictDoNothing();
    const [{ id: roleId }] = await db.select({ id: systemRoles.id }).from(systemRoles).where(eq(systemRoles.name, "super_admin"));
    const passwordHash = await hashPassword(password);
    for (const name of ["admin", "plain"] as const) {
      const id = randomUUID();
      const email = `ops003-${name}-${id}@example.invalid`;
      await db.insert(users).values({ id, email, username: `ops003-${name}-${id.slice(0, 8)}`, passwordHash, emailVerified: true });
      await db.insert(householdMembers).values({ householdId, userId: id, role: name === "admin" ? "owner" : "member" });
      if (name === "admin") await db.insert(userSystemRoles).values({ userId: id, roleId });
      const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
      actors.set(name, { id, cookie: (login.headers["set-cookie"] as unknown as string[]).join("; ") });
    }
  }, 30_000);

  afterAll(async () => {
    if (eventIds.length) await db.delete(outboxEvents).where(inArray(outboxEvents.id, eventIds));
    const ids = [...actors.values()].map(({ id }) => id);
    if (ids.length) await db.delete(userSystemRoles).where(inArray(userSystemRoles.userId, ids));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    for (const id of ids) {
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [id]);
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it("counts each kind of undelivered event, and leaves out work that is on time", async () => {
    // Other suites leave events in the shared test database, so compare with what was there.
    const before = await readOutbox();
    expect(before.processorRunning).toBe(false);

    await queue(
      { status: "completed" },
      { status: "failed", nextRetryAt: new Date(Date.now() + 30 * MINUTE_MS) },
      { status: "processing", dispatchLeaseUntil: new Date(Date.now() + 30 * MINUTE_MS) },
      { status: "processing", eventType: "transaction.created", updatedAt: new Date() },
      { status: "unknown", dispatchStartedAt: new Date() },
    );
    expect(await readOutbox()).toMatchObject({
      due: before.due, undeliverable: before.undeliverable, outcomeUnknown: before.outcomeUnknown, stalled: before.stalled,
    });

    await queue(
      { status: "pending", createdAt: ago(YEAR_MS) },
      { status: "failed", nextRetryAt: ago(10 * MINUTE_MS) },
      { status: "processing", dispatchLeaseUntil: ago(10 * MINUTE_MS) },
      // The worker ignores a retry time on a pending generic event.
      { status: "pending", eventType: "transaction.created", nextRetryAt: new Date(Date.now() + 30 * MINUTE_MS) },
      { status: "dead_letter" },
      { status: "unknown", dispatchStartedAt: ago(10 * MINUTE_MS) },
      // None of these is ever selected again: a lost claim, no retry time, and a send already started.
      { status: "processing", eventType: "transaction.created", updatedAt: ago(10 * MINUTE_MS) },
      { status: "failed", eventType: "transaction.created", updatedAt: ago(10 * MINUTE_MS) },
      { status: "failed", dispatchStartedAt: ago(10 * MINUTE_MS), updatedAt: ago(10 * MINUTE_MS) },
    );
    const after = await readOutbox();
    expect(after).toMatchObject({
      due: before.due + 4, delayed: true, undeliverable: before.undeliverable + 1,
      outcomeUnknown: before.outcomeUnknown + 1, stalled: before.stalled + 3,
    });
    expect(after.oldestDueSeconds).toBeGreaterThanOrEqual(YEAR_MS / 1000 - 60);
  });

  it("stays behind the system-role gate", async () => {
    await request(app).get(PATH).set("Cookie", actors.get("plain")!.cookie).expect(403);
    await request(app).get(PATH).expect(401);
  });
});
