/**
 * PUT /api/investments/notifications/preferences reads its threshold as exact
 * money and keeps a deliberate refusal's status. The threshold follows the
 * general notification writer's rule (notificationThresholdSchema, NEW-26): a
 * non-negative amount that fits decimal(15,2), checked by its spelling, never
 * rounded through a float. Negative values, more than 2 decimals and 1e13 or
 * more are a 400 with nothing written (the last used to reach Postgres and
 * 500). An HttpError raised inside the route (409 session context changed,
 * 404) keeps its status instead of becoming a generic 500; the refusal is
 * injected at the household lookup, the rest is real HTTP against real Postgres.
 *
 * A threshold sent as a JSON number is read as the digits the client wrote, not
 * as the parsed double: JSON.parse turns 9007199254740993 into 9007199254740992
 * and 0.0099999999999999999 into 0.01, and the second would pass the check.
 * Responses use the V7 envelope, and a 400 names the field with a message the
 * server controls (Zod's enum text would repeat the received value).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, householdMembers, households, userNotificationPreferences, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { householdRepository } from "../../../repositories/HouseholdRepository";
import { SessionContextChangedError } from "../../../core/authz/session-preconditions";
import { NotFoundError } from "../../../core/errors";

const password = "SyntheticInvestThreshold123!";
const householdId = randomUUID();
const userId = randomUUID();
const type = "price_alert";
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;

const put = (body: object, headers: Record<string, string> = {}) =>
  request(app).put("/api/investments/notifications/preferences").set("Cookie", cookie).set(headers).send(body);
const putRaw = (json: string) => request(app).put("/api/investments/notifications/preferences")
  .set("Cookie", cookie).set("Content-Type", "application/json").send(json);
const rows = () => db.select().from(userNotificationPreferences)
  .where(and(eq(userNotificationPreferences.userId, userId), eq(userNotificationPreferences.notificationType, type)));

describe("investment notification threshold is exact money and refusals keep their status", () => {
  beforeAll(async () => {
    app = await getTestApp();
    const email = `invest-threshold-${userId}@example.test`;
    await db.insert(households).values({ id: householdId, name: "Synthetic investment threshold" });
    await db.insert(users).values({
      id: userId, email, username: `invest-threshold-${userId}`, passwordHash: await hashPassword(password), emailVerified: true,
    });
    await db.insert(householdMembers).values({ userId, householdId, role: "owner" });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  }, 30000);

  beforeEach(async () => {
    await db.delete(userNotificationPreferences).where(eq(userNotificationPreferences.userId, userId));
  });

  afterAll(async () => {
    await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
    await db.delete(userNotificationPreferences).where(eq(userNotificationPreferences.userId, userId));
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(households).where(eq(households.id, householdId));
  });

  it.each([
    ["a negative amount", -1],
    ["more than 2 decimals", 12.345],
    ["a float that is not an exact cent", 0.30000000000000004],
    ["1e13, past decimal(15,2)", 1e13],
    ["1e21, written in exponent form", 1e21],
    ["a string that is not an amount", "12,50"],
  ] as const)("refuses %s with 400 and writes nothing", async (_label, thresholdAmount) => {
    const response = await put({ notificationType: type, thresholdAmount });
    expect(response.status).toBe(400);
    // The V7 envelope, as from every other validated route.
    expect(response.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
    expect(await rows()).toEqual([]);
  });

  it.each([
    ["a 16-digit integer that JSON.parse rounds", "9007199254740993"],
    ["a decimal that JSON.parse rounds to an exact cent", "0.0099999999999999999"],
    ["an exponent spelling of a whole amount", "1.5e2"],
  ])("refuses %s, sent as a JSON number, with 400 and writes nothing", async (_label, digits) => {
    const response = await putRaw(`{"notificationType":"${type}","thresholdAmount":${digits}}`);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR",
      fields: [expect.objectContaining({ field: "thresholdAmount" })] } });
    expect(await rows()).toEqual([]);
  });

  it("stores a JSON number threshold as the digits that were sent", async () => {
    const response = await putRaw(`{"notificationType":"${type}","thresholdAmount":12.50}`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, data: { thresholdAmount: "12.50" } });
    expect((await rows())[0]).toMatchObject({ thresholdAmount: "12.50" });
  });

  it("names a bad notification type with a message that does not repeat it", async () => {
    const response = await put({ notificationType: "SYNTHETIC_UNKNOWN_TYPE", emailEnabled: false });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR",
      fields: [expect.objectContaining({ field: "notificationType", code: "invalid_enum_value" })] } });
    expect(JSON.stringify(response.body)).not.toContain("SYNTHETIC_UNKNOWN_TYPE");
  });

  it("records the threshold in the audit row of a create and of an update", async () => {
    await put({ notificationType: type, thresholdAmount: "250.50" }).expect(200);
    await put({ notificationType: type, thresholdAmount: 300 }).expect(200);
    const audits = await db.select({ action: auditLogs.action, details: auditLogs.details }).from(auditLogs)
      .where(and(eq(auditLogs.userId, userId), eq(auditLogs.entityType, "user"))).orderBy(auditLogs.createdAt);
    expect(audits.slice(-2)).toMatchObject([
      { action: "CREATE", details: { newValue: { thresholdAmount: "250.50" } } },
      { action: "UPDATE", details: { oldValue: { thresholdAmount: "250.50" }, newValue: { thresholdAmount: "300.00" } } },
    ]);
  });

  it.each([
    [1234.5, "1234.50"],
    ["9999999999999.99", "9999999999999.99"],
    [0, "0.00"],
  ] as const)("stores %s exactly as %s", async (thresholdAmount, stored) => {
    const response = await put({ notificationType: type, thresholdAmount });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, data: { notificationType: type, thresholdAmount: stored } });
    expect((await rows())[0]).toMatchObject({ thresholdAmount: stored });
  });

  it.each([
    ["a session-context refusal", () => new SessionContextChangedError(), 409, "SESSION_CONTEXT_CHANGED"],
    ["a not-found refusal", () => new NotFoundError("User not found"), 404, "NOT_FOUND"],
  ] as const)("forwarding: the route passes %s on with its status instead of answering 500", async (_label, refusal, status, code) => {
    // A forwarding test, not a race test: the refusal is injected at the household lookup (a spy),
    // and only the route's catch → apiErrorMiddleware mapping is under test. The real 409 race is
    // new26.investment-preference-membership-race.realdb.integration.test.ts.
    const lookup = vi.spyOn(householdRepository, "findByUserId").mockRejectedValue(refusal());
    try {
      const response = await put({ notificationType: type, emailEnabled: false });
      expect(response.status).toBe(status);
      expect(response.body.error).toMatchObject({ code });
    } finally { lookup.mockRestore(); }
    expect(await rows()).toEqual([]);
  });

  it("still answers a generic 500 for an unexpected fault, without its text", async () => {
    const lookup = vi.spyOn(householdRepository, "findByUserId").mockRejectedValue(new Error("SYNTHETIC_FAULT_DETAIL"));
    try {
      const response = await put({ notificationType: type, emailEnabled: false });
      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ success: false, error: { code: "INTERNAL_ERROR" } });
      expect(JSON.stringify(response.body)).not.toContain("SYNTHETIC_FAULT_DETAIL");
    } finally { lookup.mockRestore(); }
  });
});
