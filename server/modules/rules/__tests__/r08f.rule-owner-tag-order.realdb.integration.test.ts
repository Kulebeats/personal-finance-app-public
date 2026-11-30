/**
 * R08f (follow-up to R08d/R08e): a rule apply whose enabled actions set a
 * member owner must queue on the household before it holds a row a tag
 * writer locks after the household. REAL DB.
 *
 * One apply runs every matched rule in one transaction (rule/service.ts
 * persistRules). Before the fix, an earlier rule's inline split replacement
 * locked the transaction and its account FOR UPDATE, and only the later
 * set_owner rule share-locked the new owner's membership. A tag writer that
 * holds the household and that membership, and then needs the transaction,
 * closes the cycle. The holder is server/testing/owner-change-race.ts.
 *
 * The apply is called through ruleService.applyRules, the entry point that
 * transaction create and import use, so the race targets a known transaction.
 */
import { and, eq, or, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, outboxEvents, rules, transactionSplits, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { ruleService } from "../../../services/RuleService";
import { raceOwnerChangeTagWriter } from "../../../testing/owner-change-race";
import { a, actors, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const condition = { type: "merchant_name", operator: "contains", value: "SHAREDTXN" };
const auditScope = () => or(eq(auditLogs.householdId, a), inArray(auditLogs.userId, Array.from(actors.values(), ({ id }) => id)));

async function clean() {
  await db.delete(rules).where(eq(rules.householdId, a));
  await db.delete(outboxEvents).where(or(eq(outboxEvents.householdId, a), eq(outboxEvents.aggregateId, ids.sharedTx)));
  await db.delete(auditLogs).where(auditScope());
}

async function seedRules(newOwnerUserId: string) {
  await db.insert(rules).values([
    { householdId: a, name: "R08f split first", enabled: true, priority: 1, conditions: [condition], conditionLogic: "all",
      actions: [{ type: "split_transaction", value: "", splitConfig: [{ percentage: 60 }, { percentage: 40 }] }] },
    { householdId: a, name: "R08f owner second", enabled: true, priority: 2, conditions: [condition], conditionLogic: "all",
      actions: [{ type: "set_owner", value: newOwnerUserId }] },
  ]);
}

describe("R08f: a rule apply that sets a member owner locks the household before any member, transaction or account row", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => { await clean(); await reset(); });
  afterAll(async () => { await clean(); await stop(); });

  it("queues on the household holding none of the tag writer's rows, then applies both rules once with one audit row", async () => {
    const owner = actors.get("owner")!.id, newOwner = actors.get("member")!.id;
    await seedRules(newOwner);
    // A rule split must match the locked account's denomination (ZMW).
    const [source] = await db.update(transactions).set({ currency: "ZMW" }).where(eq(transactions.id, ids.sharedTx)).returning();

    const { waitedOn, heldByRequest, response } = await raceOwnerChangeTagWriter(pool, {
      householdId: a, actorUserId: owner, newOwnerUserId: newOwner, transactionId: ids.sharedTx, accountId: ids.sharedAccount,
    }, () => ruleService.applyRules(source, a, { userId: owner }));

    expect(waitedOn).toBe("households");
    expect(heldByRequest).toBeNull();
    expect(response.ownerUserId).toBe(newOwner);
    const [saved] = await db.select().from(transactions).where(eq(transactions.id, ids.sharedTx));
    expect(saved.ownerUserId).toBe(newOwner);
    const splits = await db.select().from(transactionSplits).where(eq(transactionSplits.transactionId, ids.sharedTx));
    expect(splits.map((split) => split.amount).sort()).toEqual(["4.44", "6.67"]);
    const audits = await db.select().from(auditLogs)
      .where(and(auditScope(), eq(auditLogs.action, "UPDATE"), eq(auditLogs.entityType, "transaction")));
    expect(audits.map((row) => row.entityId)).toEqual([ids.sharedTx]);
  });
});
