/**
 * OPS-007 / NEW-31: a weekly-recap settings save commits together with its
 * audit row. The audit is written inside the settings write's transaction,
 * after the household is locked, so a failed audit insert rolls the settings
 * back and the request fails. The failure is a real one: a trigger on the
 * audit_logs insert, aimed at this user's recap-settings row only. Real HTTP
 * against real Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, householdMembers, households, userDisplaySettings, userNotificationPreferences, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";

const password = "SyntheticRecapAuditTx123!";
const householdId = randomUUID();
const userId = randomUUID();
const TRIGGER = "ops007_refuse_recap_settings_audit";
const LOCK_WAIT_DEADLINE_MS = 5_000;
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;

const patchSettings = (data: object) =>
  request(app).patch("/api/weekly-recap/settings").set("Cookie", cookie).send(data);
const readSettings = async () =>
  (await request(app).get("/api/weekly-recap/settings").set("Cookie", cookie).expect(200)).body.data;
const settingsAudits = () => db.select().from(auditLogs).where(and(
  eq(auditLogs.userId, userId), eq(auditLogs.entityType, "user"),
  sql`${auditLogs.details}->>'action' = 'weekly_recap_settings_update'`,
));

async function refuseThisUsersRecapAudit(): Promise<void> {
  // DDL takes no bind parameters; the id is a generated UUID.
  await pool.query(`CREATE OR REPLACE FUNCTION ${TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.entity_id = '${userId}'::uuid AND NEW.details->>'action' = 'weekly_recap_settings_update' THEN
        RAISE EXCEPTION 'synthetic recap settings audit failure';
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query(`CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${TRIGGER}()`);
}

async function clearSettingsAndAudits(): Promise<void> {
  await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
  await db.delete(userNotificationPreferences).where(eq(userNotificationPreferences.userId, userId));
  await db.delete(userDisplaySettings).where(eq(userDisplaySettings.userId, userId));
}

async function dropTrigger(): Promise<void> {
  await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER} ON audit_logs`);
  await pool.query(`DROP FUNCTION IF EXISTS ${TRIGGER}()`);
}

/** Waits until a backend is blocked by `holderPid` while taking the household's KEY SHARE lock. */
async function waitForHouseholdLockWait(holderPid: number): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ waiting: string }>(`SELECT count(*)::text AS waiting FROM pg_stat_activity
      WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%from "households"%for key share%'`, [holderPid]);
    if (rows[0].waiting !== "0") return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the settings save never waited on the household lock");
}

describe("OPS-007 recap settings are audited in the settings write's transaction", () => {
  beforeAll(async () => {
    app = await getTestApp();
    const email = `ops007-recap-${userId}@example.test`;
    await db.insert(households).values({ id: householdId, name: "Synthetic recap settings audit" });
    await db.insert(users).values({
      id: userId, email, username: `ops007-recap-${userId}`, passwordHash: await hashPassword(password),
      emailVerified: true, fullName: "Synthetic Recap Owner",
    });
    await db.insert(householdMembers).values({ userId, householdId, role: "owner" });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  }, 30000);

  // Each case starts from no saved settings and no audit rows.
  beforeEach(clearSettingsAndAudits);

  afterAll(async () => {
    await dropTrigger();
    await clearSettingsAndAudits();
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(households).where(eq(households.id, householdId));
  });

  it("writes one household audit row with the settings it saved", async () => {
    await patchSettings({ dayOfWeek: 3, includeGoals: false }).expect(200);

    const rows = await settingsAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "UPDATE", householdId, entityId: userId,
      details: { action: "weekly_recap_settings_update", settings: { dayOfWeek: 3, includeGoals: false } },
    });
    expect(await readSettings()).toMatchObject({ dayOfWeek: 3, includeGoals: false, emailEnabled: false });
  });

  it("rolls the settings back and fails the request when the audit insert fails", async () => {
    await patchSettings({ dayOfWeek: 3, includeGoals: false }).expect(200);
    await refuseThisUsersRecapAudit();
    try {
      await patchSettings({ dayOfWeek: 5, emailEnabled: true, includeGoals: true }).expect(500);
    } finally {
      await dropTrigger();
    }

    expect(await readSettings()).toMatchObject({ dayOfWeek: 3, includeGoals: false, emailEnabled: false });
    expect(await settingsAudits()).toHaveLength(1);
  });

  it("takes the household lock before it locks or writes the user's settings", async () => {
    const holder = await pool.connect();
    try {
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM households WHERE id = $1 FOR UPDATE", [householdId]);
      const pending = patchSettings({ dayOfWeek: 6 }).then((response) => response);
      await waitForHouseholdLockWait(pid);

      // Blocked on the household, the save holds no user lock yet: NOWAIT gets it at once.
      const probe = await pool.connect();
      try {
        await probe.query("BEGIN");
        await expect(probe.query("SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT", [userId])).resolves.toBeDefined();
      } finally {
        await probe.query("ROLLBACK");
        probe.release();
      }

      await holder.query("COMMIT");
      expect((await pending).status).toBe(200);
    } finally {
      // A no-op after COMMIT; ends the lock if an assertion above failed first.
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await readSettings()).toMatchObject({ dayOfWeek: 6 });
  });
});
