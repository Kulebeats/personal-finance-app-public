/**
 * NEW-32: the goal status and T-bill maturity jobs and a tag merge commit with
 * their audit row or not at all. Each holds the household before it locks a
 * row, so an erasure that already holds the household can finish first.
 */
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogs, goals, grzTBills, tags } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../__tests__/signed-household-fixture";
import { db, pool } from "../../db";
import { businessAuditService } from "../../services/BusinessAuditService";
import { processTBillMaturities } from "../../services/investment/processTBillMaturities";
import { goalStatusWorklist, runGoalStatusRecalculation } from "../goalStatusWorker";

let actor: SignedHousehold;

async function insertReachedGoal(): Promise<string> {
  const [goal] = await db.insert(goals).values({
    householdId: actor.householdId, name: "Synthetic reached goal", type: "save_up", goalType: "other",
    currency: "ZMW", targetAmount: "1000.00", currentAmount: "1000.00", status: "on_track",
  }).returning({ id: goals.id });
  return goal.id;
}

async function insertDueBill(): Promise<string> {
  const [bill] = await db.insert(grzTBills).values({
    householdId: actor.householdId, accountId: await insertAccount(actor), tbillName: "Synthetic due bill",
    faceValue: "1000.00", purchasePrice: "950.00", purchaseDate: "2026-01-05", maturityDate: "2026-04-06", tenorDays: 91,
  }).returning({ id: grzTBills.id });
  return bill.id;
}

async function insertTag(name: string): Promise<string> {
  const [tag] = await db.insert(tags).values({ householdId: actor.householdId, name }).returning({ id: tags.id });
  return tag.id;
}

const goalRow = async (id: string) => (await db.select().from(goals).where(eq(goals.id, id)))[0];
const billRow = async (id: string) => (await db.select().from(grzTBills).where(eq(grzTBills.id, id)))[0];
const auditsOf = (entityId: string) => db
  .select({ userId: auditLogs.userId, action: auditLogs.action, entityType: auditLogs.entityType, details: auditLogs.details })
  .from(auditLogs).where(and(eq(auditLogs.householdId, actor.householdId), eq(auditLogs.entityId, entityId)));

/** The audit row for `entityId` is written, then its write fails. */
function failAuditOf(entityId: string) {
  const log = businessAuditService.log.bind(businessAuditService);
  vi.spyOn(businessAuditService, "log").mockImplementation(async (entry) => {
    await log(entry);
    if (entry.entityId === entityId) throw new Error("Synthetic audit failure");
  });
}

/** Holds the household as erasure does, and proves `work` waits for it without having locked `row`. */
async function waitsWithoutLocking(row: { table: "goals" | "grz_tbills" | "tags"; id: string }, work: () => Promise<unknown>) {
  const erasure = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await erasure.query("BEGIN");
    await erasure.query("select id from households where id = $1 for update", [actor.householdId]);
    const { rows: [backend] } = await erasure.query<{ pid: number }>("select pg_backend_pid() as pid");
    pending = work();
    await expect.poll(async () => (await pool.query(
      "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [backend.pid],
    )).rowCount, { timeout: 10_000 }).toBe(1);
    const free = await erasure.query(`select id from ${row.table} where id = $1 for update nowait`, [row.id]);
    expect(free.rowCount).toBe(1);
  } finally {
    try {
      await erasure.query("ROLLBACK");
    } finally {
      erasure.release();
      await pending;
    }
  }
}

beforeAll(async () => { actor = await createSignedHousehold("new32-job-audit", "ZMW"); }, 30_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(goals).where(eq(goals.householdId, actor.householdId));
  await db.delete(grzTBills).where(eq(grzTBills.householdId, actor.householdId));
});
afterAll(() => actor.cleanup(async () => { await db.delete(tags).where(eq(tags.householdId, actor.householdId)); }));

describe("goal status job", () => {
  it("records a status change once, by field name only, and nothing when nothing changed", async () => {
    const goalId = await insertReachedGoal();
    await runGoalStatusRecalculation();
    await runGoalStatusRecalculation();

    expect(await goalRow(goalId)).toMatchObject({ status: "completed", isCompleted: true });
    expect(await auditsOf(goalId)).toEqual([{
      userId: null, action: "UPDATE", entityType: "goal",
      details: { actor: "system", trigger: "goal_status", changed: ["status", "isCompleted"] },
    }]);
  }, 30_000);

  it("leaves a goal unchanged when its audit row fails, counts it, and still updates the others", async () => {
    vi.spyOn(goalStatusWorklist, "read").mockImplementation(() =>
      db.select({ id: goals.id, householdId: goals.householdId }).from(goals)
        .where(and(eq(goals.isArchived, false), eq(goals.householdId, actor.householdId))));
    const goalIds = [await insertReachedGoal(), await insertReachedGoal(), await insertReachedGoal()];
    const failingId = goalIds[1];
    const before = await goalRow(failingId);
    failAuditOf(failingId);

    expect(await runGoalStatusRecalculation()).toMatchObject({ totalGoals: 3, failed: 1 });
    expect(await goalRow(failingId)).toEqual(before);
    expect(await auditsOf(failingId)).toEqual([]);
    for (const goalId of [goalIds[0], goalIds[2]]) {
      expect(await goalRow(goalId)).toMatchObject({ status: "completed", isCompleted: true });
      expect(await auditsOf(goalId)).toHaveLength(1);
    }
  }, 30_000);
});

describe("household held first", () => {
  it("by the goal status job", async () => {
    const goalId = await insertReachedGoal();
    await waitsWithoutLocking({ table: "goals", id: goalId }, runGoalStatusRecalculation);
    expect((await goalRow(goalId)).status).toBe("completed");
  }, 30_000);

  it("by the T-bill maturity job", async () => {
    const billId = await insertDueBill();
    await waitsWithoutLocking({ table: "grz_tbills", id: billId }, processTBillMaturities);
    expect((await billRow(billId)).status).toBe("awaiting_receipt");
  }, 30_000);

  it("by a tag merge", async () => {
    const targetTagId = await insertTag("Synthetic target");
    const sourceTagId = await insertTag("Synthetic source");
    let status = 0;
    await waitsWithoutLocking({ table: "tags", id: sourceTagId }, async () => {
      status = (await request(actor.app).post("/api/tags/merge").set(actor.headers)
        .send({ sourceTagIds: [sourceTagId], targetTagId })).status;
    });
    expect(status).toBe(200);
    expect(await db.select({ id: tags.id }).from(tags).where(eq(tags.householdId, actor.householdId))).toEqual([{ id: targetTagId }]);
  }, 30_000);
});
