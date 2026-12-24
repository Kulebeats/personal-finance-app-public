import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { securityAuditLogs, sessionRevocations, userLoginHistory, users, userSessions } from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { notificationService } from "../../../services/NotificationService";
import * as sessionIdentity from "../../../services/session-identity";
import { authSecurityMonitor } from "../auth.security.monitor";

const password = "SyntheticNew37LoginHistory123!";
const backupCode = "AAAABBBB";
const loginPath = "/api/auth/login";
const historyPath = "/api/settings/security/login-history";
const currentUserPath = "/api/auth/me";
let app: Awaited<ReturnType<typeof getTestApp>>;
let userId: string;
let email: string;
const failedSessionIds = new Set<string>();

function captureFailedAdmission(beforeRegister?: (sid: string) => Promise<void>) {
  const register = sessionIdentity.registerSessionIdentity;
  return vi.spyOn(sessionIdentity, "registerSessionIdentity").mockImplementation(async (...args) => {
    const [actor, data] = args;
    if (actor.id === userId) {
      failedSessionIds.add(data.sessionToken);
      if (beforeRegister) await beforeRegister(data.sessionToken);
    }
    return register(...args);
  });
}

async function evidence() {
  const history = await db.select({ id: userLoginHistory.id, success: userLoginHistory.success })
    .from(userLoginHistory).where(eq(userLoginHistory.userId, userId)).orderBy(userLoginHistory.id);
  const tracking = await db.select({ id: userSessions.id }).from(userSessions)
    .where(eq(userSessions.userId, userId)).orderBy(userSessions.id);
  const audit = await db.select({ eventType: securityAuditLogs.eventType, details: securityAuditLogs.details })
    .from(securityAuditLogs).where(eq(securityAuditLogs.userId, userId)).orderBy(securityAuditLogs.id);
  const { rows: [store] } = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM session WHERE sess->>'userId' = $1", [userId],
  );
  return { history, tracking, audit, sessionCount: store.count };
}

function expectSuccesses(state: Awaited<ReturnType<typeof evidence>>, count: number) {
  expect(state.history.map(row => row.success)).toEqual(Array<boolean>(count).fill(true));
  expect(state.tracking).toHaveLength(count);
  expect(state.sessionCount).toBe(count);
  expect(state.audit.filter(row => row.eventType === "LOGIN_SUCCESS")).toHaveLength(count);
}

/** Fail after the real actor-scoped INSERT succeeds, to exercise transaction rollback. */
function failHistoryInsert() {
  const query = Client.prototype.query;
  const reached = vi.fn();
  const intercept = function (this: Client, ...args: unknown[]) {
    const command = args[0];
    const text = typeof command === "string" ? command
      : command && typeof command === "object" && "text" in command ? command.text : undefined;
    const isHistory = typeof text === "string" && /^insert into "user_login_history"/i.test(text);
    if (isHistory && Array.isArray(args[1]) && args[1].includes(userId) && !reached.mock.calls.length) {
      return Promise.resolve(Reflect.apply(query, this, args)).then(() => {
        reached();
        throw new Error("Synthetic login history insert failure");
      });
    }
    return Reflect.apply(query, this, args);
  };
  const spy = vi.spyOn(Client.prototype, "query").mockImplementation(intercept as typeof Client.prototype.query);
  return { spy, reached };
}

describe("NEW-37 successful login history follows session admission", () => {
  beforeAll(async () => { app = await getTestApp(); });

  beforeEach(async () => {
    userId = randomUUID();
    email = "new37-login-" + userId + "@example.invalid";
    await db.insert(users).values({
      id: userId, email, username: "new37-login-" + userId,
      passwordHash: await hashPassword(password), emailVerified: true,
    });
    // Observe the post-admission side effects without geolocation or notification delivery.
    vi.spyOn(authSecurityMonitor, "checkGeoAnomaly").mockResolvedValue(undefined);
    vi.spyOn(notificationService, "triggerNewLogin").mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const sids = [...failedSessionIds];
    failedSessionIds.clear();
    await pool.query(
      "DELETE FROM session WHERE sess->>'userId' = $1 OR sess->>'mfaPendingUserId' = $1 OR sid = ANY($2::text[])",
      [userId, sids],
    );
    await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("does not record a success when real identity admission refuses the regenerated session", async () => {
    const observer = request.agent(app);
    await observer.post(loginPath).send({ email, password }).expect(200);
    const before = await evidence();
    expectSuccesses(before, 1);
    const admission = captureFailedAdmission(async sid => {
      await db.insert(sessionRevocations).values({
        userId, sessionIdHash: sessionIdentity.sessionIdentityHash(sid),
      });
    });

    const refused = request.agent(app);
    try {
      const response = await refused.post(loginPath).send({ email, password }).expect(401);
      expect(response.body.error.code).toBe("UNAUTHORIZED");
      expect(failedSessionIds.size).toBe(1);
    } finally {
      admission.mockRestore();
    }

    await refused.get(currentUserPath).expect(401);
    const readback = await observer.get(historyPath).expect(200);
    expect(readback.body.data.history).toMatchObject(before.history);
    expect(await evidence()).toEqual(before);
    expect(authSecurityMonitor.checkGeoAnomaly).toHaveBeenCalledOnce();
  });

  it("rolls back the tracking row and history insert together and permits a clean login", async () => {
    const before = await evidence();
    expectSuccesses(before, 0);
    const failed = request.agent(app);
    const { spy, reached } = failHistoryInsert();
    const admission = captureFailedAdmission();
    try {
      await failed.post(loginPath).send({ email, password }).expect(500);
      expect(reached).toHaveBeenCalledOnce();
      expect(failedSessionIds.size).toBe(1);
    } finally {
      admission.mockRestore();
      spy.mockRestore();
    }

    await failed.get(currentUserPath).expect(401);
    expect(await evidence()).toEqual(before);
    expect(authSecurityMonitor.checkGeoAnomaly).not.toHaveBeenCalled();
    expect(notificationService.triggerNewLogin).not.toHaveBeenCalled();

    const retry = request.agent(app);
    await retry.post(loginPath).send({ email, password }).expect(200);
    await retry.get(currentUserPath).expect(200);
    const saved = await evidence();
    expectSuccesses(saved, 1);
    expect((await retry.get(historyPath).expect(200)).body.data.history).toMatchObject(saved.history);
    expect(authSecurityMonitor.checkGeoAnomaly).toHaveBeenCalledOnce();
  });

  it("records no success for a pending MFA challenge and exactly one on completion", async () => {
    await db.update(users).set({
      mfaEnabled: true, mfaMethod: "email",
      mfaBackupCodes: [await hashPassword(backupCode)], mfaBackupCodesGeneratedAt: new Date(),
    }).where(eq(users.id, userId));
    const client = request.agent(app);
    const pending = await client.post(loginPath).send({ email, password }).expect(200);
    expect(pending.body.data.requiresMfa).toBe(true);
    await client.get(currentUserPath).expect(401);
    expectSuccesses(await evidence(), 0);
    expect(authSecurityMonitor.checkGeoAnomaly).not.toHaveBeenCalled();

    await client.post("/api/auth/mfa/verify").send({ code: backupCode }).expect(200);
    await client.get(currentUserPath).expect(200);
    const saved = await evidence();
    expectSuccesses(saved, 1);
    expect(saved.audit.filter(row => row.eventType === "MFA_VERIFIED"))
      .toEqual([{ eventType: "MFA_VERIFIED", details: { action: "login", method: "backup" } }]);
    expect((await client.get(historyPath).expect(200)).body.data.history).toMatchObject(saved.history);
    expect(authSecurityMonitor.checkGeoAnomaly).toHaveBeenCalledOnce();
  });
});
