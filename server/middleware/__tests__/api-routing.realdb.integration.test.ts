/**
 * NEW-33: unknown /api paths answer a V7 JSON 404 (never the SPA's index.html, never an HTML
 * "Cannot GET"), and a malformed id on the money routers answers 400 VALIDATION_ERROR instead of
 * reaching Postgres and returning 500. Real HTTP against the real routers and real Postgres.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLogs, filterPresets, merchants, session, sessionRevocations, users, userSessions } from "@shared/schema";
import { createSignedHousehold, stepUpSignedHousehold, type SignedHousehold } from "../../__tests__/signed-household-fixture";
import { db } from "../../db";

type Verb = "get" | "post" | "put" | "patch" | "delete";
let fx: SignedHousehold;
const uuid = randomUUID();

function call(verb: Verb, path: string) {
  return request(fx.app)[verb](path).set(fx.headers);
}

describe("NEW-33 API routing (real Postgres)", () => {
  beforeAll(async () => {
    fx = await createSignedHousehold("new33-routing");
  }, 30000);

  afterAll(async () => {
    if (fx) await fx.cleanup();
  });

  describe("unknown /api paths", () => {
    it.each(["get", "post", "put", "patch", "delete"] as const)("%s answers a JSON 404 in the V7 envelope", async verb => {
      const res = await call(verb, "/api/definitely-not-a-route");

      expect(res.status).toBe(404);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      expect(res.body).toMatchObject({ success: false, error: { code: "NOT_FOUND", message: expect.any(String) } });
    });

    it("answers a JSON 404 under a known prefix too", async () => {
      const res = await call("get", "/api/recurring/nope/nope/nope");

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ success: false, error: { code: "NOT_FOUND" } });
    });

    it("does not alias /api/v1/* onto /api/* (the v1 mount only forwards, it never strips the prefix)", async () => {
      const res = await call("get", "/api/v1/accounts");

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ success: false, error: { code: "NOT_FOUND" } });
    });

    it("still serves real routes", async () => {
      await call("get", "/api/accounts").expect(200);
    });
  });

  describe("malformed ids", () => {
    const cases: ReadonlyArray<readonly [Verb, string]> = [
      ["get", "/api/transactions/not-a-uuid"],
      ["get", `/api/transactions/${uuid}/attachments/not-a-uuid/download`],
      ["get", "/api/accounts/not-a-uuid"],
      ["get", "/api/budgets/not-a-uuid"],
      ["get", "/api/goals/not-a-uuid"],
      ["delete", `/api/goals/${uuid}/accounts/not-a-uuid`],
      ["get", "/api/recurring/not-a-uuid"],
      ["get", "/api/recurring/detect"],
      ["get", "/api/rules/not-a-uuid"],
      ["get", "/api/receipts/not-a-uuid"],
      ["get", "/api/investments/holdings/not-a-uuid"],
      ["get", "/api/merchants/not-a-uuid"],
    ];

    it.each(cases)("%s %s answers 400 VALIDATION_ERROR", async (verb, path) => {
      const res = await call(verb, path);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
    });

    it.each(["accounts", "budgets", "goals", "rules", "merchants"])("a well-formed unknown id on /api/%s is not a 400 or 500", async prefix => {
      const res = await call("get", `/api/${prefix}/${uuid}`);

      expect(res.status).not.toBe(400);
      expect(res.status).toBeLessThan(500);
    });
  });

  it("validates signed merchant rename ids and changes only the caller's merchant on success", async () => {
    const other = await createSignedHousehold("new33-merchant-rename-peer");
    try {
      const path = "/api/merchants";
      const ownOriginal = { name: "Synthetic merchant before rename " + randomUUID() };
      const otherOriginal = { name: "Synthetic other household merchant " + randomUUID() };
      const rename = { name: "Synthetic merchant after rename " + randomUUID() };

      const ownCreate = await call("post", path).send(ownOriginal).expect(201);
      const otherCreate = await request(other.app).post(path).set(other.headers).send(otherOriginal).expect(201);
      const ownId: string = ownCreate.body.data.merchant.id;
      const otherId: string = otherCreate.body.data.merchant.id;
      const missingId = randomUUID();
      const householdIds = [fx.householdId, other.householdId];

      const stored = async () => ({
        rows: await db.select().from(merchants).where(inArray(merchants.householdId, householdIds)).orderBy(merchants.id),
        audits: await db.select().from(auditLogs).where(and(
          eq(auditLogs.entityType, "merchant"),
          or(
            inArray(auditLogs.householdId, householdIds),
            inArray(auditLogs.userId, [fx.userId, other.userId]),
            inArray(auditLogs.entityId, [ownId, otherId, missingId]),
          ),
        )).orderBy(auditLogs.id),
      });
      const before = await stored();
      expect(before.rows).toHaveLength(2);
      expect(before.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ownId, householdId: fx.householdId, ...ownOriginal }),
        expect.objectContaining({ id: otherId, householdId: other.householdId, ...otherOriginal }),
      ]));
      expect(before.audits).toHaveLength(2);
      expect(before.audits).toEqual(expect.arrayContaining([
        expect.objectContaining({ entityId: ownId, householdId: fx.householdId, userId: fx.userId, action: "CREATE" }),
        expect.objectContaining({ entityId: otherId, householdId: other.householdId, userId: other.userId, action: "CREATE" }),
      ]));

      const malformed = await call("put", path + "/not-a-uuid").send(rename).expect(400);
      expect(malformed.headers["content-type"]).toMatch(/application\/json/);
      expect(malformed.body).toEqual({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid id: expected a UUID",
          timestamp: expect.any(String),
          fields: [{ field: "id", message: "Must be a valid UUID" }],
        },
      });
      expect(await stored()).toEqual(before);

      const notFound = {
        success: false,
        error: { code: "NOT_FOUND", message: "Merchant not found", timestamp: expect.any(String) },
      };
      for (const id of [missingId, otherId]) {
        const refused = await call("put", path + "/" + id).send(rename).expect(404);
        expect(refused.headers["content-type"]).toMatch(/application\/json/);
        expect(refused.body).toEqual(notFound);
        expect(await stored()).toEqual(before);
      }

      const updated = await call("put", path + "/" + ownId).send(rename).expect(200);
      const readback = await call("get", path + "/" + ownId).expect(200);
      const after = await stored();
      expect(after.rows).toEqual(before.rows.map(row => row.id === ownId
        ? { ...row, ...rename, updatedAt: expect.any(Date) }
        : row));
      const saved = after.rows.find(row => row.id === ownId)!;
      const merchant = { ...saved, createdAt: saved.createdAt!.toISOString(), updatedAt: saved.updatedAt!.toISOString() };
      expect(updated.body).toEqual({ success: true, data: { merchant } });
      expect(readback.body).toEqual({ success: true, data: { merchant, aliases: [] } });

      const priorAuditIds = new Set(before.audits.map(row => row.id));
      expect(after.audits.filter(row => priorAuditIds.has(row.id))).toEqual(before.audits);
      expect(after.audits.filter(row => !priorAuditIds.has(row.id))).toMatchObject([{
        householdId: fx.householdId, userId: fx.userId, entityType: "merchant", entityId: ownId, action: "UPDATE",
        details: { newValue: rename, changes: null },
      }]);
    } finally {
      await other.cleanup();
    }
  }, 30_000);

  it("returns safe field errors for invalid filter preset creation and persists one valid create", async () => {
    const stored = async () => ({
      presets: await db.select().from(filterPresets).where(and(
        eq(filterPresets.householdId, fx.householdId), eq(filterPresets.userId, fx.userId),
      )).orderBy(filterPresets.id),
      creates: await db.select({
        householdId: auditLogs.householdId, userId: auditLogs.userId, entityType: auditLogs.entityType,
        entityId: auditLogs.entityId, action: auditLogs.action, details: auditLogs.details,
      }).from(auditLogs).where(and(
        eq(auditLogs.householdId, fx.householdId), eq(auditLogs.userId, fx.userId),
        eq(auditLogs.entityType, "filter_preset"), eq(auditLogs.action, "CREATE"),
      )).orderBy(auditLogs.id),
    });
    const path = "/api/filter-presets";
    const fields = { name: "Synthetic NEW-33 filter", filters: { search: "synthetic-groceries" } };
    const unsupportedContext = "synthetic-unsupported-context";
    const before = await stored();
    expect(before).toEqual({ presets: [], creates: [] });

    for (const body of [fields, { ...fields, context: unsupportedContext }]) {
      const res = await call("post", path).send(body);
      expect(res.status).toBe(400);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      expect(res.body).toMatchObject({
        success: false,
        error: { code: "VALIDATION_ERROR", fields: [{ field: "context", message: expect.stringMatching(/\S/) }] },
      });
      expect(res.text).not.toContain(unsupportedContext);
      expect(await stored()).toEqual(before);
    }

    const context = "transactions";
    const created = await call("post", path).send({ ...fields, context });
    expect(created.status).toBe(201);
    const id: unknown = created.body.data?.id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const expected = { id, householdId: fx.householdId, userId: fx.userId, ...fields, context, isDefault: false, isShared: false };
    expect(created.body).toMatchObject({ success: true, data: expected });

    // Presets cascade with the signed fixture's household and its cleanup removes these audit rows.
    const after = await stored();
    expect(after.presets).toMatchObject([expected]);
    expect(after.creates).toEqual([{
      householdId: fx.householdId, userId: fx.userId, entityType: "filter_preset", entityId: id, action: "CREATE",
      details: { newValue: { name: fields.name, context, isDefault: false, isShared: false, filterKeyCount: 1 } },
    }]);
  });

  it("returns the fixed 404 for a missing session without revoking the signed device", async () => {
    await stepUpSignedHousehold(fx);
    const missingId = randomUUID();
    const missingTrackingRow = () => db.select({ id: userSessions.id }).from(userSessions).where(eq(userSessions.id, missingId));
    const stored = async () => ({
      devices: await db.select({
        id: userSessions.id, userId: userSessions.userId, createdAt: userSessions.createdAt, expiresAt: userSessions.expiresAt,
        live: sql<boolean>`exists (
          select 1 from ${session} where ${session.sid} = ${userSessions.sessionToken}
            and ${session.sess}->>'userId' = ${fx.userId} and ${session.expire} > now()
        )`,
      }).from(userSessions).where(eq(userSessions.userId, fx.userId)).orderBy(userSessions.id),
      revocations: await db.select({ revokedAt: sessionRevocations.revokedAt }).from(sessionRevocations)
        .where(eq(sessionRevocations.userId, fx.userId)).orderBy(sessionRevocations.revokedAt),
      generation: await db.select({ value: users.securityGeneration }).from(users).where(eq(users.id, fx.userId)),
      audits: await db.select({ id: auditLogs.id, entityId: auditLogs.entityId, action: auditLogs.action })
        .from(auditLogs).where(and(eq(auditLogs.userId, fx.userId), eq(auditLogs.entityType, "session"),
          inArray(auditLogs.action, ["REVOKE_SESSION", "REVOKE_ALL_SESSIONS"]))).orderBy(auditLogs.id),
    });

    expect(await missingTrackingRow()).toEqual([]);
    const before = await stored();
    expect(before.devices).toMatchObject([{ id: expect.any(String), userId: fx.userId, live: true }]);
    expect(before.generation).toMatchObject([{ value: expect.any(Number) }]);

    const res = await call("delete", `/api/settings/security/sessions/${missingId}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: { message: "Session not found" } });
    expect(await stored()).toEqual(before);
    expect(await missingTrackingRow()).toEqual([]);

    const me = await call("get", "/api/auth/me").expect(200);
    expect(me.body.data.user.id).toBe(fx.userId);
  });
});
