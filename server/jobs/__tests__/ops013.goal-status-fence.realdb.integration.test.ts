/**
 * OPS-013: the goal status job under the scheduled-run fence. A run that a newer
 * run replaced, or that lost its lease, writes no further goal, activity or audit
 * row; a write already admitted still finishes. The worklist is narrowed to this
 * test's household.
 * OPS-003: the scheduled job goals.status journals a failing goal, and the same
 * period can be run again by hand (the job has no automatic recovery window).
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, goalActivityLog, goals, households, jobs } from "@shared/schema";
import { createSignedHousehold, type SignedHousehold } from "../../__tests__/signed-household-fixture";
import { runUnderFence } from "../../core/scheduling/jobRunFence";
import { SCHEDULED_RUN_PREFIX, startJobRun, type ScheduledPeriod } from "../../core/scheduling/jobJournal";
import { SCHEDULED_JOBS } from "../../core/scheduling/jobRegistry";
import { runScheduledJob } from "../../core/scheduling/scheduledJob";
import { db } from "../../db";
import { businessAuditService } from "../../services/BusinessAuditService";
import { goalStatusWorklist, runGoalStatusRecalculation } from "../goalStatusWorker";

/** A slot of goals.status that no other test or real schedule uses. */
const SLOT = new Date("2001-03-14T05:00:00.000Z");
let actor: SignedHousehold;
let jobName: string;

const identity = () => `${jobName}@${SLOT.toISOString()}`;
const journalRows = () => and(eq(jobs.name, `${SCHEDULED_RUN_PREFIX}${jobName}`), eq(jobs.idempotencyKey, identity()));

async function startRun(): Promise<string> {
  const period: ScheduledPeriod = { identity: identity(), scheduledFor: SLOT };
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
beforeEach(() => {
  vi.spyOn(goalStatusWorklist, "read").mockImplementation(() =>
    db.select({ id: goals.id, householdId: goals.householdId }).from(goals)
      .where(and(eq(goals.isArchived, false), eq(goals.householdId, actor.householdId))));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(goals).where(eq(goals.householdId, actor.householdId));
  await db.delete(jobs).where(journalRows());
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

  it("leaves a goal as saved and counts it as failed when the household's zone is unusable", async () => {
    jobName = `test.ops013-goals-${randomUUID().slice(0, 8)}`;
    const [goalId] = await insertReachedGoals(1);
    const before = await effectsOf(goalId);
    const [{ timeZone }] = await db.select({ timeZone: households.timeZone }).from(households)
      .where(eq(households.id, actor.householdId));
    await db.update(households).set({ timeZone: "Invalid/Zone" }).where(eq(households.id, actor.householdId));
    try {
      expect(await runGoalStatusRecalculation()).toMatchObject({ totalGoals: 1, updatedCount: 0, failed: 1 });
      expect(await effectsOf(goalId)).toEqual(before);
    } finally {
      await db.update(households).set({ timeZone }).where(eq(households.id, actor.householdId));
    }
  }, 30_000);
});

describe("goals.status under the scheduler", () => {
  it("journals a failing goal as a partial failure, updates the others, and a second run of the period completes it", async () => {
    jobName = "goals.status";
    const job = SCHEDULED_JOBS.find((candidate) => candidate.name === jobName);
    if (!job) throw new Error("goals.status is not registered with the scheduler");
    const [failingId, otherId] = await insertReachedGoals(2);
    const before = await effectsOf(failingId);
    const log = businessAuditService.log.bind(businessAuditService);
    const fault = vi.spyOn(businessAuditService, "log").mockImplementation(async (entry) => {
      await log(entry);
      if (entry.entityId === failingId) throw new Error("Synthetic audit failure");
    });

    expect(await runScheduledJob(job, undefined, SLOT)).toMatchObject({ status: "failed", errorCode: "PARTIAL_FAILURE" });
    expect(await effectsOf(failingId)).toEqual(before);
    expect(await effectsOf(otherId)).toMatchObject(DONE);

    fault.mockRestore();
    expect(await runScheduledJob(job, undefined, SLOT)).toMatchObject({ status: "completed", summary: { failed: 0 } });
    expect(await allEffects([failingId, otherId])).toMatchObject([DONE, DONE]);
    expect(await runScheduledJob(job, undefined, SLOT)).toEqual({ status: "skipped", reason: "PERIOD_DONE" });
    const runs = await db.select({ status: jobs.status, lastError: jobs.lastError }).from(jobs)
      .where(journalRows()).orderBy(jobs.startedAt);
    expect(runs).toEqual([{ status: "failed", lastError: "PARTIAL_FAILURE" }, { status: "completed", lastError: null }]);
  }, 30_000);
});
