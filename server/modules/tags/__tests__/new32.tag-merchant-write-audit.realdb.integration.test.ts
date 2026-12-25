/**
 * NEW-32: a tag or merchant write commits with its audit row or not at all,
 * and adding the default tags or merchants records one row for each.
 */
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogs, merchants, tags } from "@shared/schema";
import { createSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { businessAuditService } from "../../../services/BusinessAuditService";

type Verb = "post" | "put" | "delete";
let actor: SignedHousehold;

const call = (verb: Verb, path: string, body: object = {}) => request(actor.app)[verb](path).set(actor.headers).send(body);
const auditsOf = (entityType: "tag" | "merchant") => db
  .select({ action: auditLogs.action, entityId: auditLogs.entityId, userId: auditLogs.userId }).from(auditLogs)
  .where(and(eq(auditLogs.householdId, actor.householdId), eq(auditLogs.entityType, entityType)));
const stored = async () => ({
  tags: await db.select().from(tags).where(eq(tags.householdId, actor.householdId)).orderBy(tags.id),
  merchants: await db.select().from(merchants).where(eq(merchants.householdId, actor.householdId)).orderBy(merchants.id),
  audits: await db.select().from(auditLogs).where(eq(auditLogs.householdId, actor.householdId)).orderBy(auditLogs.id),
});

/** The next audit row is written, then its write fails. */
function failNextAudit() {
  const log = businessAuditService.log.bind(businessAuditService);
  vi.spyOn(businessAuditService, "log").mockImplementationOnce(async (entry) => {
    await log(entry);
    throw new Error("Synthetic audit failure");
  });
}

beforeAll(async () => { actor = await createSignedHousehold("new32-org-audit", "ZMW"); }, 30_000);
afterEach(() => vi.restoreAllMocks());
afterAll(() => actor.cleanup(async () => { await db.delete(tags).where(eq(tags.householdId, actor.householdId)); }));

describe("tag and merchant write audit", () => {
  it("rolls back each write whose audit row fails", async () => {
    const tagId: string = (await call("post", "/api/tags", { name: "Synthetic kept tag" }).expect(201)).body.data.id;
    const merchantId: string = (await call("post", "/api/merchants", { name: "Synthetic kept merchant" }).expect(201)).body.data.merchant.id;
    const before = await stored();

    const writes: ReadonlyArray<readonly [Verb, string, object]> = [
      ["post", "/api/tags", { name: "Synthetic lost tag" }],
      ["put", `/api/tags/${tagId}`, { name: "Synthetic lost rename" }],
      ["post", `/api/tags/${tagId}/archive`, {}],
      ["delete", `/api/tags/${tagId}`, {}],
      ["post", "/api/tags/defaults", {}],
      ["post", "/api/merchants", { name: "Synthetic lost merchant" }],
      ["put", `/api/merchants/${merchantId}`, { name: "Synthetic lost rename" }],
      ["post", "/api/merchants/seed", {}],
    ];
    for (const [verb, path, body] of writes) {
      failNextAudit();
      expect((await call(verb, path, body)).status, `${verb} ${path}`).toBe(500);
      vi.restoreAllMocks();
      expect(await stored(), `${verb} ${path}`).toEqual(before);
    }
  }, 30_000);

  it("records one row for each default tag and merchant it adds", async () => {
    const tagsBefore = await auditsOf("tag"), merchantsBefore = await auditsOf("merchant");
    const addedTags = (await call("post", "/api/tags/defaults").expect(200)).body.data.tags as { id: string }[];
    const addedMerchants = (await call("post", "/api/merchants/seed").expect(200)).body.data.merchants as { id: string }[];

    const newIds = (rows: Awaited<ReturnType<typeof auditsOf>>, before: number) => {
      expect(rows.every((row) => row.action === "CREATE" && row.userId === actor.userId)).toBe(true);
      expect(rows.length).toBeGreaterThan(before);
      return rows.map((row) => row.entityId);
    };
    expect(newIds(await auditsOf("tag"), tagsBefore.length)).toEqual(expect.arrayContaining(addedTags.map((tag) => tag.id)));
    expect(newIds(await auditsOf("merchant"), merchantsBefore.length)).toEqual(expect.arrayContaining(addedMerchants.map((merchant) => merchant.id)));
  });
});
