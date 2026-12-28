/**
 * OPS-013: the goal status job under the scheduled-run fence. A run that a newer
 * run replaced, or that lost its lease, writes no further goal, activity or audit
 * row; a write already admitted still finishes. The job reads every household, so
 * the cases compare their own goals, and counts against a run made just before.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogs, goalActivityLog, goals, households, jobs } from "@shared/schema";
import { createSignedHousehold, type SignedHousehold } from "../../__tests__/signed-household-fixture";
import { runUnderFence } from "../../core/scheduling/jobRunFence";
import { SCHEDULED_RUN_PREFIX, startJobRun, type ScheduledPeriod } from "../../core/scheduling/jobJournal";
import { db } from "../../db";
import { businessAuditService } from "../../services/BusinessAuditService";
import { runGoalStatusRecalculation } from "../goalStatusWorker";

const SLOT = new Date("2026-11-17T05:00:00.000Z");
let actor: SignedHousehold;
let jobName: string;

async function startRun(): Promise<string> {
  const period: ScheduledPeriod = { identity: `${jobName}@${SLOT.toISOString()}`, scheduledFor: SLOT };
  const runId = await startJobRun(jobName, period);
  if (!runId) throw new Error("Expected a new run of the period");
  return runId;
}

/** Goals whose progress already meets the target, so the job has a status to write for each. */
async function insertReachedGoals(count: number): Promise<string[]> {
  const rows = await db.insert(goals).values(Array.from({ length: count }, (_, index) => ({
    householdId: actor.householdId, name: `Synthetic reached goal ${index}`, type: "save_up" as const, goalType: "other" as const,
    currency: "ZMW", targetAmount: "1000.00", currentAmount: "1000.00", status: "on_track" as const,
  }))).returning({ id: goals.id });
  return rows.map(({ id }) => id);
}

/** Everything the job may write for one goal. */
async function effectsOf(goalId: string) {
  const [[goal], activities, audits] = await Promise.all([
    db.select().from(goals).where(eq(goals.id, goalId)),
    db.select({ id: goalActivityLog.id }).from(goalActivityLog).where(eq(goalActivityLog.goalId, goalId)),
    db.select({ id: auditLogs.id }).from(auditLogs)
      .where(and(eq(auditLogs.householdId, actor.householdId), eq(auditLogs.entityId, goalId))),
  ]);
  return { goal, activities: activities.length, audits: audits.length };
}

const allEffects = (goalIds: string[]) => Promise.all(goalIds.map(effectsOf));
const DONE = { goal: { status: "completed", isCompleted: true }, activities: 1, audits: 1 };

beforeAll(async () => { actor = await createSignedHousehold("ops013-goal-fence", "ZMW"); }, 30_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(goals).where(eq(goals.householdId, actor.householdId));
  await db.delete(jobs).where(eq(jobs.name, `${SCHEDULED_RUN_PREFIX}${jobName}`));
});
afterAll(() => actor.cleanup());

describe("goal status job under the run fence", () => {
  it("writes nothing once a newer run took the period; the newer run writes each goal once", async () => {
    jobName = `test.ops013-goals-${randomUUID().slice(0, 8)}`;
    const goalIds = await insertReachedGoals(2);
    const before = await allEffects(goalIds);
    const replaced = await startRun();
    const winner = await startRun();

    await expect(runUnderFence({ runId: replaced, isLeaseLost: () => false }, runGoalStatusRecalculation))
      .rejects.toMatchObject({ code: "RUN_SUPERSEDED" });
    expect(await allEffects(goalIds)).toEqual(before);

    await runUnderFence({ runId: winner, isLeaseLost: () => false }, runGoalStatusRecalculation);
    expect(await allEffects(goalIds)).toMatchObject([DONE, DONE]);
  }, 30_000);

  it("finishes the goal it was admitted for when the lease is lost, and writes no other", async () => {
    jobName = `test.ops013-goals-${randomUUID().slice(0, 8)}`;
    const goalIds = await insertReachedGoals(3);
    const before = await allEffects(goalIds);
    const runId = await startRun();
    let isLost = false;
    const log = businessAuditService.log.bind(businessAuditService);
    vi.spyOn(businessAuditService, "log").mockImplementation(async (entry) => {
      await log(entry);
      // Inside the first goal's transaction, after its fence check.
      if (entry.entityId && goalIds.includes(entry.entityId)) isLost = true;
    });

    await expect(runUnderFence({ runId, isLeaseLost: () => isLost }, runGoalStatusRecalculation))
      .rejects.toMatchObject({ code: "RUN_SUPERSEDED" });

    const after = await allEffects(goalIds);
    const written = after.filter(({ goal }) => goal.status === "completed");
    expect(written).toMatchObject([DONE]);
    expect(after.filter(({ goal }) => goal.status !== "completed"))
      .toEqual(before.filter(({ goal }) => goal.id !== written[0].goal.id));
  }, 30_000);

  it("counts a goal it leaves as saved because the household's zone is unusable", async () => {
    jobName = `test.ops013-goals-${randomUUID().slice(0, 8)}`;
    const { skipped, failed } = await runGoalStatusRecalculation();
    const [goalId] = await insertReachedGoals(1);
    const before = await effectsOf(goalId);
    const [{ timeZone }] = await db.select({ timeZone: households.timeZone }).from(households)
      .where(eq(households.id, actor.householdId));
    await db.update(households).set({ timeZone: "Invalid/Zone" }).where(eq(households.id, actor.householdId));
    try {
      expect(await runGoalStatusRecalculation()).toMatchObject({ skipped: skipped + 1, failed });
      expect(await effectsOf(goalId)).toEqual(before);
    } finally {
      await db.update(households).set({ timeZone }).where(eq(households.id, actor.householdId));
    }
  }, 30_000);
});
