import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { auditLogs, householdMembers, households, netWorthSnapshots, securityAuditLogs, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { getTestApp } from "../../../__tests__/fixtures";

const currentHousehold = randomUUID();
const previousHousehold = randomUUID();
const householdForCascade = randomUUID();
const owner = randomUUID();
const member = randomUUID();
const physicalDeleteRecipient = randomUUID();
const householdIds = [currentHousehold, previousHousehold, householdForCascade];
const userIds = [owner, member, physicalDeleteRecipient];
const password = "SyntheticRecapCapture123!";
const memberEmail = `new31-member-${member}@example.invalid`;
const closedWeek = { start: "2024-02-26", end: "2024-03-03" };
const unavailable = { status: "unavailable", reason: "FINANCIAL_DATA_UNAVAILABLE" };
const sections = {
  netWorth: unavailable,
  spending: { status: "unavailable", reason: "MISSING_FX_RATE" },
};

type CaptureOptions = { start?: string; end?: string; version?: number; currency?: string; sections?: unknown };
function insertCapture(recipientId: string, householdId: string, options: CaptureOptions = {}) {
  const { start = closedWeek.start, end = closedWeek.end, version = 1, currency = "ZMW", sections: data = sections } = options;
  // SQL deliberately exercises storage constraints without an application writer.
  return pool.query(
    `INSERT INTO public.weekly_recap_period_captures
       (recipient_user_id, household_id, period_start, period_end, version, reporting_currency, sections)
     VALUES ($1, $2, $3::date, $4::date, $5, $6, $7::jsonb)
     RETURNING period_start::text, period_end::text, version, reporting_currency, sections`,
    [recipientId, householdId, start, end, version, currency, JSON.stringify(data)],
  );
}

async function recipientCaptures(userId: string) {
  const result = await pool.query(
    `SELECT to_jsonb(c) AS capture FROM public.weekly_recap_period_captures c
     WHERE recipient_user_id = $1 ORDER BY household_id, period_start, period_end, version`,
    [userId],
  );
  return result.rows;
}

describe("NEW-31 recap period capture storage and erasure", () => {
  beforeAll(async () => {
    await db.insert(households).values(householdIds.map(id => ({ id, name: "Synthetic recap capture", currency: "ZMW" })));
    const passwordHash = await hashPassword(password);
    await db.insert(users).values(userIds.map(id => ({
      id, email: id === member ? memberEmail : `new31-capture-${id}@example.invalid`,
      username: `new31-capture-${id}`, passwordHash, emailVerified: true,
    })));
    await db.insert(householdMembers).values([
      { userId: owner, householdId: currentHousehold, role: "owner" },
      { userId: member, householdId: currentHousehold, role: "member" },
    ]);
  }, 30_000);

  afterAll(async () => {
    await pool.query(`DELETE FROM "session" WHERE sess->>'userId' = ANY($1)`, [userIds]);
    await db.delete(securityAuditLogs).where(inArray(securityAuditLogs.userId, userIds));
    await db.delete(auditLogs).where(inArray(auditLogs.userId, userIds));
    await db.delete(auditLogs).where(inArray(auditLogs.householdId, householdIds));
    await db.delete(households).where(inArray(households.id, householdIds));
    await db.delete(users).where(inArray(users.id, userIds));
  }, 30_000);

  it("stores one version-one row per exact period and rejects malformed captures", async () => {
    const result = await insertCapture(physicalDeleteRecipient, currentHousehold);
    expect(result.rows).toEqual([{
      period_start: closedWeek.start, period_end: closedWeek.end, version: 1, reporting_currency: "ZMW", sections,
    }]);

    await expect(insertCapture(physicalDeleteRecipient, currentHousehold)).rejects.toMatchObject({ code: "23505" });
    await expect(insertCapture(physicalDeleteRecipient, currentHousehold, { version: 2 })).rejects.toMatchObject({ code: "23514" });
    await expect(insertCapture(physicalDeleteRecipient, currentHousehold, { end: "2024-03-04" })).rejects.toMatchObject({ code: "23514" });
    await expect(insertCapture(physicalDeleteRecipient, currentHousehold, { start: "infinity", end: "infinity" })).rejects.toMatchObject({ code: "23514" });
    await expect(insertCapture(physicalDeleteRecipient, currentHousehold, { currency: "usd" })).rejects.toMatchObject({ code: "23514" });
    await expect(insertCapture(physicalDeleteRecipient, currentHousehold, { sections: { spending: unavailable } }))
      .rejects.toMatchObject({ code: "23514" });
    await expect(insertCapture(physicalDeleteRecipient, currentHousehold, { sections: { netWorth: unavailable, spending: null } }))
      .rejects.toMatchObject({ code: "23514" });
    await expect(insertCapture(randomUUID(), currentHousehold)).rejects.toMatchObject({ code: "23503" });
    await expect(insertCapture(physicalDeleteRecipient, randomUUID())).rejects.toMatchObject({ code: "23503" });

    await insertCapture(physicalDeleteRecipient, currentHousehold, { start: "2024-02-27", end: "2024-03-04" });
    await insertCapture(physicalDeleteRecipient, previousHousehold);
    expect(await recipientCaptures(physicalDeleteRecipient)).toHaveLength(3);

    await db.delete(users).where(eq(users.id, physicalDeleteRecipient));
    expect(await recipientCaptures(physicalDeleteRecipient)).toEqual([]);
    const retainedHouseholds = await db.select({ id: households.id }).from(households)
      .where(inArray(households.id, [currentHousehold, previousHousehold]));
    expect(retainedHouseholds).toHaveLength(2);
  });

  it("cascades a physical household deletion and retains the recipient", async () => {
    await insertCapture(owner, householdForCascade);
    await db.delete(households).where(eq(households.id, householdForCascade));
    const removed = await pool.query("SELECT 1 FROM public.weekly_recap_period_captures WHERE household_id = $1", [householdForCascade]);
    expect(removed.rows).toEqual([]);
    const [retained] = await db.select({ id: users.id }).from(users).where(eq(users.id, owner));
    expect(retained?.id).toBe(owner);
  });

  it("erases a signed member's capture payloads across households while retaining a co-member's row and household worth", async () => {
    await insertCapture(owner, currentHousehold);
    await insertCapture(member, currentHousehold);
    await insertCapture(member, previousHousehold);
    const [worthBefore] = await db.insert(netWorthSnapshots).values({
      householdId: currentHousehold, date: closedWeek.end, currency: "ZMW",
      totalAssets: "91.23", totalLiabilities: "0.00", netWorth: "91.23",
    }).returning();
    const ownerBefore = await recipientCaptures(owner);
    const memberBefore = await recipientCaptures(member);
    expect(ownerBefore).toHaveLength(1);
    expect(memberBefore).toHaveLength(2);

    const app = await getTestApp();
    const login = await request(app).post("/api/auth/login").send({ email: memberEmail, password }).expect(200);
    const cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
    await request(app).patch("/api/weekly-recap/settings").set("Cookie", cookie)
      .send({ dayOfWeek: 5, includeGoals: false, includeRecurring: false }).expect(200);
    expect(await recipientCaptures(member)).toEqual(memberBefore);
    await request(app).post("/api/settings/security/step-up").set("Cookie", cookie).send({ password }).expect(200);
    await request(app).post("/api/settings/account/delete").set("Cookie", cookie).send({ password }).expect(200);

    const [tombstone] = await db.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, member));
    expect(tombstone?.erasedAt).toBeInstanceOf(Date);
    expect(await recipientCaptures(member)).toEqual([]);
    expect(await recipientCaptures(owner)).toEqual(ownerBefore);
    const [worthAfter] = await db.select().from(netWorthSnapshots).where(eq(netWorthSnapshots.id, worthBefore.id));
    expect(worthAfter).toEqual(worthBefore);
  }, 60_000);
});
