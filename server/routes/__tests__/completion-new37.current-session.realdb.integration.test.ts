import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { auditLogs, householdMembers, households, securityAuditLogs, users, userSessions } from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";
import { db, pool } from "../../db";
import { authSecurityMonitor } from "../../modules/auth/auth.security.monitor";
import { notificationService } from "../../services/NotificationService";

const sessionsPath = "/api/settings/security/sessions";
const historyPath = "/api/settings/security/login-history";
const password = "SyntheticCurrentSession123!";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Assert public field names separately so any accidental secret value stays out of assertion output.
const publicSessionFields = [
  "browser", "createdAt", "deviceName", "deviceType", "id", "ipAddress",
  "isCurrent", "isTrusted", "lastActiveAt", "location", "os",
];

it("marks the signed device independently of trust and revokes only the selected other device after step-up", async () => {
  const app = await getTestApp();
  const userId = randomUUID();
  const householdId = randomUUID();
  const email = "current-session-" + userId + "@example.invalid";
  const headers = { "X-Capital-Subject": userId, "X-Capital-Household": householdId };
  const first = request.agent(app);
  const second = request.agent(app);
  const tracking = () => db.select({ id: userSessions.id, token: userSessions.sessionToken })
    .from(userSessions).where(eq(userSessions.userId, userId));

  // Keep real authentication, tracking, login history and audits; suppress unrelated delivery.
  vi.spyOn(authSecurityMonitor, "checkGeoAnomaly").mockResolvedValue(undefined);
  vi.spyOn(notificationService, "triggerNewLogin").mockResolvedValue(undefined);
  try {
    await db.insert(households).values({ id: householdId, name: "Synthetic current session" });
    await db.insert(users).values({
      id: userId, email, username: "current-session-" + userId,
      emailVerified: true, passwordHash: await hashPassword(password),
    });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });

    await first.post("/api/auth/login").send({ email, password }).expect(200);
    const initialDevices = await tracking();
    expect(initialDevices).toHaveLength(1);
    const [firstSession] = initialDevices;
    if (!firstSession) throw new Error("First signed login did not register its device");
    expect(firstSession.id).toMatch(uuid);

    await second.post("/api/auth/login").send({ email, password }).expect(200);
    const devices = await tracking();
    expect(devices).toHaveLength(2);
    const secondSession = devices.find(device => device.id !== firstSession.id);
    if (!secondSession) throw new Error("Second signed login did not register a unique device");
    expect(secondSession.id).toMatch(uuid);

    await db.update(userSessions).set({ isTrusted: false }).where(eq(userSessions.id, firstSession.id));
    await db.update(userSessions).set({ isTrusted: true }).where(eq(userSessions.id, secondSession.id));

    const expectNoCredential = (response: request.Response) => {
      expect(devices.some(device => response.text.includes(device.token))).toBe(false);
      expect(response.text.includes(password)).toBe(false);
    };
    const expectSessions = (response: request.Response, expected: object[]) => {
      expect(response.body.success).toBe(true);
      expectNoCredential(response);
      const rows = response.body.data.sessions as Record<string, unknown>[];
      expect(rows.map(row => Object.keys(row).sort())).toEqual(expected.map(() => publicSessionFields));
      expect(rows).toEqual(expect.arrayContaining(expected.map(row => expect.objectContaining(row))));
    };

    expectSessions(await first.get(sessionsPath).set(headers).expect(200), [
      { id: firstSession.id, isCurrent: true, isTrusted: false },
      { id: secondSession.id, isCurrent: false, isTrusted: true },
    ]);
    expectSessions(await second.get(sessionsPath).set(headers).expect(200), [
      { id: firstSession.id, isCurrent: false, isTrusted: false },
      { id: secondSession.id, isCurrent: true, isTrusted: true },
    ]);

    const canonicalHistory = await first.get(sessionsPath + "/login-history").set(headers).expect(200);
    const legacyHistory = await first.get(historyPath).set(headers).expect(200);
    for (const response of [canonicalHistory, legacyHistory]) {
      expect(response.body.success).toBe(true);
      expectNoCredential(response);
      const history = response.body.data.history as Record<string, unknown>[];
      expect(history).toHaveLength(2);
      for (const row of history) {
        expect(Object.keys(row).sort()).toEqual([
          "deviceName", "failureReason", "id", "ipAddress", "location", "loginTime", "success",
        ]);
        expect(row.success).toBe(true);
      }
    }
    expect(legacyHistory.body).toEqual(canonicalHistory.body);

    const target = sessionsPath + "/" + secondSession.id;
    const gated = await first.delete(target).set(headers).expect(401);
    expect(gated.body.error.code).toBe("STEP_UP_REQUIRED");
    await second.get(sessionsPath).set(headers).expect(200);

    await first.post("/api/settings/security/step-up").set(headers).send({ password }).expect(200);
    const revoked = await first.delete(target).set(headers).expect(200);
    expect(revoked.body.success).toBe(true);
    expectNoCredential(revoked);
    const denied = await second.get(sessionsPath).set(headers).expect(401);
    expect(denied.body.error.code).toBe("UNAUTHORIZED");
    expectSessions(await first.get(sessionsPath).set(headers).expect(200), [
      { id: firstSession.id, isCurrent: true, isTrusted: false },
    ]);
  } finally {
    vi.restoreAllMocks();
    await pool.query("DELETE FROM session WHERE sess->>'userId' = $1 OR sess->>'mfaPendingUserId' = $1", [userId]);
    await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
    await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(households).where(eq(households.id, householdId));
  }
});
