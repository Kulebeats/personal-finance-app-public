/**
 * R08d (Codex G2 follow-up): a bulk owner change to another member
 * (PUT /api/transactions/bulk-owner) must queue on the household before it
 * holds a member row a tag writer locks after it. REAL DB, REAL HTTP.
 *
 * Before the fix the owner batch (services/transaction/owner.ts) key-shared the
 * household, which a tag writer's NO KEY UPDATE does not wait on, then
 * share-locked the actor's grant, locked the transactions and accounts FOR
 * UPDATE, and only then share-locked the new owner's membership. When the new
 * owner's id sorts first, the writer holds the new owner and waits on the actor
 * while the batch holds the actor and waits on the new owner: a deadlock.
 * The holder is server/testing/owner-change-race.ts.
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

describe("R08d: a bulk owner change locks the household before any member, transaction or account row", () => {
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

  it("queues on the household holding none of the tag writer's rows, then saves once with its audit row", async () => {
    const { waitedOn, heldByRequest, response } = await raceOwnerChangeTagWriter(pool, {
      householdId: a, actorUserId: actors.get("member")!.id, newOwnerUserId: newOwnerId(),
      transactionId: ids.sharedTx, accountId: ids.sharedAccount,
    }, () => request(app).put("/api/transactions/bulk-owner").set("Cookie", actors.get("member")!.cookie)
      .send({ transactionIds: [ids.sharedTx], ownerUserId: newOwnerId() }).then((result) => result));

    expect(waitedOn).toBe("households");
    expect(heldByRequest).toBeNull();
    // Once the writer ends, the batch still saves the new owner once, with its UPDATE audit row.
    expect(response.status).toBe(200);
    const [saved] = await db.select().from(transactions).where(eq(transactions.id, ids.sharedTx));
    expect(saved.ownerUserId).toBe(newOwnerId());
    const audits = await db.select().from(auditLogs)
      .where(and(auditScope(), eq(auditLogs.action, "UPDATE"), eq(auditLogs.entityType, "transaction")));
    expect(audits.map((row) => row.entityId)).toEqual([ids.sharedTx]);
  });
});
