/**
 * R08e (follow-up to R08d): a single-transaction owner change to another member
 * (PUT /api/transactions/:id/owner, or PUT /api/transactions/:id with
 * ownerUserId) must queue on the household before it holds a member row a tag
 * writer locks after it. REAL DB, REAL HTTP.
 *
 * Before the fix the update writer (repositories/TransactionUpdateWriter.ts)
 * key-shared the household through the grant, which a tag writer's NO KEY
 * UPDATE does not wait on, then share-locked the actor's grant, locked the
 * transaction and its account FOR UPDATE, and only then share-locked the new
 * owner's membership: the same cycle as R08d. The holder is
 * server/testing/owner-change-race.ts.
 */
import { and, eq, or, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, outboxEvents, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { raceOwnerChangeTagWriter } from "../../../testing/owner-change-race";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const newOwnerId = () => actors.get("admin")!.id;
const auditScope = () => or(eq(auditLogs.householdId, a), inArray(auditLogs.userId, Array.from(actors.values(), ({ id }) => id)));
const ROUTES = {
  "owner route": () => `/api/transactions/${ids.sharedTx}/owner`,
  "ordinary update": () => `/api/transactions/${ids.sharedTx}`,
} as const;

describe("R08e: a single owner change locks the household before any member, transaction or account row", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await db.delete(auditLogs).where(auditScope());
    await reset();
  });
  afterEach(async () => {
    await db.delete(outboxEvents).where(or(eq(outboxEvents.householdId, a), eq(outboxEvents.aggregateId, ids.sharedTx)));
    await db.delete(auditLogs).where(auditScope());
  });
  afterAll(stop);

  it.each(Object.keys(ROUTES) as (keyof typeof ROUTES)[])(
    "the %s queues on the household holding none of the tag writer's rows, then saves once with its audit row",
    async (route) => {
      const { waitedOn, heldByRequest, response } = await raceOwnerChangeTagWriter(pool, {
        householdId: a, actorUserId: actors.get("member")!.id, newOwnerUserId: newOwnerId(),
        transactionId: ids.sharedTx, accountId: ids.sharedAccount,
      }, () => request(app).put(ROUTES[route]()).set("Cookie", actors.get("member")!.cookie)
        .send({ ownerUserId: newOwnerId() }).then((result) => result));

      expect(waitedOn).toBe("households");
      expect(heldByRequest).toBeNull();
      expect(response.status).toBe(200);
      const [saved] = await db.select().from(transactions).where(eq(transactions.id, ids.sharedTx));
      expect(saved.ownerUserId).toBe(newOwnerId());
      const audits = await db.select().from(auditLogs)
        .where(and(auditScope(), eq(auditLogs.action, "UPDATE"), eq(auditLogs.entityType, "transaction")));
      expect(audits.map((row) => row.entityId)).toEqual([ids.sharedTx]);
    },
  );
});
