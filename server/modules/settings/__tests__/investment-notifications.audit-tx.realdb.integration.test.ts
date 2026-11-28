/**
 * NEW-26 follow-up: PUT /api/investments/notifications/preferences commits the
 * preference write together with its audit row. The write and its audit run in
 * one transaction, so a failed audit rolls the write back and the route answers
 * 500 (Rules 9 and 10). Real HTTP against real Postgres.
 *
 * A user with no household is audited too (owner ruling, 28 Nov 2026): the row
 * carries a null household id, never a sentinel, in the same transaction.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, householdMembers, households, userNotificationPreferences, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";

const password = "SyntheticInvestPrefAuditTx123!";
const householdId = randomUUID();
const userId = randomUUID();
const loneUserId = randomUUID();
const existingType = "price_alert";
const freshType = "coupon_payment";
const createdType = "maturity_reminder";
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;
let loneCookie: string;

const preference = async (notificationType: string) => {
  const [row] = await db.select().from(userNotificationPreferences).where(and(
    eq(userNotificationPreferences.userId, userId),
    eq(userNotificationPreferences.notificationType, notificationType),
  ));
  return row;
};
const auditRows = (actor = userId) => db.select().from(auditLogs)
  .where(and(eq(auditLogs.userId, actor), eq(auditLogs.entityType, "user")));
const put = (body: object, as = cookie) =>
  request(app).put("/api/investments/notifications/preferences").set("Cookie", as).send(body);

/**
 * The real audit writer runs; Postgres refuses its audit_logs insert for this user only, through
 * a targeted trigger. A writer that swallowed the failure would let the save commit and fail here.
 */
async function withFailingAudit(action: () => Promise<unknown>, actor = userId) {
  const name = `new26_audit_fail_${actor.replace(/-/g, "").slice(0, 12)}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $failure$
    BEGIN
      IF NEW.user_id = '${actor}'::uuid AND NEW.entity_type = 'user' THEN
        RAISE EXCEPTION 'NEW-26 synthetic audit insert failure';
      END IF;
      RETURN NEW;
    END $failure$`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    await action();
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`);
    await pool.query(`DROP FUNCTION IF EXISTS ${name}()`);
  }
}

describe("NEW-26 investment notification preference saves are audited in the same transaction", () => {
  beforeAll(async () => {
    app = await getTestApp();
    const email = `invest-pref-audit-tx-${userId}@example.test`;
    await db.insert(households).values({ id: householdId, name: "Synthetic investment preference audit" });
    await db.insert(users).values({
      id: userId, email, username: `invest-pref-audit-tx-${userId}`, passwordHash: await hashPassword(password),
      emailVerified: true, fullName: "Synthetic Investment Preference Owner",
    });
    await db.insert(householdMembers).values({ userId, householdId, role: "owner" });
    await db.insert(userNotificationPreferences).values({
      userId, notificationType: existingType, emailEnabled: true, inAppEnabled: true, pushEnabled: false,
    });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
    const loneEmail = `invest-pref-audit-tx-${loneUserId}@example.test`;
    await db.insert(users).values({
      id: loneUserId, email: loneEmail, username: `invest-pref-audit-tx-${loneUserId}`,
      passwordHash: await hashPassword(password), emailVerified: true,
    });
    const loneLogin = await request(app).post("/api/auth/login").send({ email: loneEmail, password }).expect(200);
    loneCookie = (loneLogin.headers["set-cookie"] as unknown as string[]).join("; ");
  }, 30000);

  afterAll(async () => {
    for (const actor of [userId, loneUserId]) {
      await db.delete(auditLogs).where(eq(auditLogs.userId, actor));
      await db.delete(userNotificationPreferences).where(eq(userNotificationPreferences.userId, actor));
      await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [actor]);
    }
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(users).where(eq(users.id, loneUserId));
    await db.delete(households).where(eq(households.id, householdId));
  });

  it("rolls an existing preference update back when its audit row cannot be written", async () => {
    await withFailingAudit(() => put({ notificationType: existingType, emailEnabled: false }).expect(500));

    expect(await preference(existingType)).toMatchObject({ emailEnabled: true, inAppEnabled: true });
    expect(await auditRows()).toEqual([]);
  });

  it("rolls a new preference back when its audit row cannot be written", async () => {
    await withFailingAudit(() => put({ notificationType: freshType, emailEnabled: true }).expect(500));

    expect(await preference(freshType)).toBeUndefined();
    expect(await auditRows()).toEqual([]);
  });

  it("writes the audit row with the real household id for a create and for an update", async () => {
    // A type no other case writes, so the CREATE does not depend on test order.
    const created = await put({ notificationType: createdType, emailEnabled: false }).expect(200);
    const existing = await preference(existingType);
    await put({ notificationType: existingType, emailEnabled: false }).expect(200);

    const rows = await auditRows();
    const auditFor = (action: string, metadataAction: string) => rows.find(row => row.action === action
      && (row.details as { action?: string }).action === metadataAction);
    expect(auditFor("CREATE", "investment_notification_preference_create")).toMatchObject({
      householdId, entityId: created.body.data.id,
      details: expect.objectContaining({ newValue: {
        notificationType: createdType, inAppEnabled: true, emailEnabled: false, pushEnabled: false, thresholdAmount: null,
      } }),
    });
    expect(auditFor("UPDATE", "investment_notification_preference_update")).toMatchObject({
      householdId, entityId: existing.id,
      details: expect.objectContaining({
        oldValue: { inAppEnabled: true, emailEnabled: true, pushEnabled: false, thresholdAmount: null },
      }),
    });
    expect(await preference(existingType)).toMatchObject({ emailEnabled: false });
  });

  it("audits a household-free create and update with a null household id", async () => {
    const created = await put({ notificationType: existingType, emailEnabled: false, thresholdAmount: "100" }, loneCookie).expect(200);
    await put({ notificationType: existingType, thresholdAmount: "200" }, loneCookie).expect(200);

    const rows = await auditRows(loneUserId);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.householdId === null && row.entityId === created.body.data.id)).toBe(true);
    const byAction = (action: string) => rows.find(row => row.action === action);
    expect(byAction("CREATE")).toMatchObject({ details: expect.objectContaining({
      action: "investment_notification_preference_create",
      newValue: { notificationType: existingType, inAppEnabled: true, emailEnabled: false, pushEnabled: false, thresholdAmount: "100.00" },
    }) });
    expect(byAction("UPDATE")).toMatchObject({ details: expect.objectContaining({
      action: "investment_notification_preference_update",
      oldValue: expect.objectContaining({ thresholdAmount: "100.00" }),
      newValue: expect.objectContaining({ thresholdAmount: "200.00" }),
    }) });
  });

  it("rolls a household-free save back when its audit row cannot be written", async () => {
    await withFailingAudit(() => put({ notificationType: freshType, emailEnabled: true }, loneCookie).expect(500), loneUserId);

    const [row] = await db.select().from(userNotificationPreferences).where(and(
      eq(userNotificationPreferences.userId, loneUserId), eq(userNotificationPreferences.notificationType, freshType)));
    expect(row).toBeUndefined();
    expect((await auditRows(loneUserId)).filter(audit => audit.action === "CREATE"
      && (audit.details as { newValue?: { notificationType?: string } }).newValue?.notificationType === freshType)).toEqual([]);
  });
});
