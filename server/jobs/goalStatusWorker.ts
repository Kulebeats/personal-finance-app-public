import { db } from "../db";
import { goals } from "@shared/schema";
import { and, eq } from "drizzle-orm";
import { logger } from "../utils/logger";
import { withTransaction } from "../utils/withTransaction";
import { Money } from "../core/money";
import { assertJobRunCurrent, isRunFenced } from "../core/scheduling/jobRunFence";
import { buildGoalBalanceUpdate, calculatePercentComplete } from "../services/goalCalculations";
import { goalActivityLogService } from "../services/GoalActivityLogService";
import { businessAuditService } from "../services/BusinessAuditService";
import { holdHousehold } from "../repositories/householdKeyShare";
import { HouseholdCalendarUnavailable, householdToday } from "../services/householdCalendarToday";

/**
 * Each household's calendar date for this run, read once per household (NEW-15).
 * Null when the household's zone is unusable: its goals are left as saved
 * rather than recomputed on another calendar.
 */
function householdDates() {
  const dates = new Map<string, string | null>();
  return async (householdId: string): Promise<string | null> => {
    if (dates.has(householdId)) return dates.get(householdId) ?? null;
    let today: string | null = null;
    try {
      today = await householdToday(db, householdId);
    } catch (error) {
      if (!(error instanceof HouseholdCalendarUnavailable)) throw error;
      logger.error("Goal status recalculation skipped a household with an unusable time zone", {
        job: "goal-status", householdId, error: error.message,
      });
    }
    dates.set(householdId, today);
    return today;
  };
}

// Small threshold for detecting meaningful changes (half cent)
const CHANGE_THRESHOLD = "0.005";

function hasGoalUpdate(goal: typeof goals.$inferSelect, update: ReturnType<typeof buildGoalBalanceUpdate>) {
  // Use Money class for amount comparison (no parseFloat)
  const previousAmount = Money.from(goal.currentAmount);
  const nextAmount = Money.from(update.currentAmount);
  const amountDiff = previousAmount.subtract(nextAmount).abs();
  const amountChanged = amountDiff.gt(CHANGE_THRESHOLD);

  // Handle projection comparison with Money class
  const previousProjection = goal.monthlyProjection
    ? Money.from(goal.monthlyProjection)
    : null;
  const nextProjection = update.monthlyProjection
    ? Money.from(update.monthlyProjection)
    : null;

  let projectionChanged = false;
  if ((previousProjection === null) !== (nextProjection === null)) {
    projectionChanged = true;
  } else if (previousProjection !== null && nextProjection !== null) {
    const projectionDiff = previousProjection.subtract(nextProjection).abs();
    projectionChanged = projectionDiff.gt(CHANGE_THRESHOLD);
  }

  const projectedDateChanged =
    String(goal.projectedCompletionDate ?? "") !==
    String(update.projectedCompletionDate ?? "");

  const statusChanged = update.status !== goal.status;
  const completionChanged = update.isCompleted !== goal.isCompleted;

  return (
    amountChanged ||
    projectionChanged ||
    projectedDateChanged ||
    statusChanged ||
    completionChanged
  );
}

/**
 * Recomputes one goal under its row lock, so a contribution, completion or
 * reopening committed since the batch was listed is never overwritten.
 */
async function recalculateGoal(goalId: string, householdId: string, today: string) {
  return withTransaction(async (tx) => {
    await holdHousehold(tx, householdId);
    const [goal] = await tx.select().from(goals)
      .where(and(eq(goals.id, goalId), eq(goals.isArchived, false)))
      .for("update").limit(1);
    if (!goal) return { updated: false, statusChanged: false };
    // Keep Money throughout - buildGoalBalanceUpdate accepts Money directly (FIX: DATA-MONEY-CROSS-001)
    const update = buildGoalBalanceUpdate(goal, Money.from(goal.currentAmount), today);
    if (!hasGoalUpdate(goal, update)) return { updated: false, statusChanged: false };

    // A scheduled run that a newer run replaced writes nothing more (OPS-013).
    await assertJobRunCurrent(tx);
    const [updatedGoal] = await tx
      .update(goals)
      .set({ ...update, updatedAt: new Date() })
      .where(eq(goals.id, goal.id))
      .returning();

    const statusChanged = update.status !== goal.status;
    if (statusChanged) {
      await goalActivityLogService.log({
        goalId: goal.id,
        activityType: "status_changed",
        amount: null,
        previousBalance: Money.from(goal.currentAmount),
        newBalance: Money.from(updatedGoal.currentAmount),
        metadata: {
          previousStatus: goal.status,
          newStatus: update.status,
          percentComplete: calculatePercentComplete(updatedGoal),
        },
        createdBy: null,
        tx,
      });
    }
    const changed = [
      ...(statusChanged ? ["status"] : []),
      ...(update.isCompleted !== goal.isCompleted ? ["isCompleted"] : []),
    ];
    // Rule 9. A forecast alone moves daily and is not recorded. Field names only:
    // progress can come from a member's private account (R10).
    if (changed.length > 0) {
      await businessAuditService.log({
        userId: null, householdId: goal.householdId, action: "UPDATE", entityType: "goal", entityId: goal.id,
        details: { actor: "system", trigger: "goal_status", changed },
        tx,
      });
    }
    return { updated: true, statusChanged };
  });
}

/** The goals one run works through; tests narrow it to their own, as every household shares the database. */
export const goalStatusWorklist = {
  read: () => db.select({ id: goals.id, householdId: goals.householdId }).from(goals).where(eq(goals.isArchived, false)),
};

/**
 * Recomputes every active goal. One goal's failure is logged and counted, and the
 * rest still run, so a scheduled run can journal a partial failure (A-21). A run
 * that a newer run replaced stops at once. `skipped` counts the goals left as
 * saved because their household's time zone is unusable.
 */
export async function runGoalStatusRecalculation() {
  const activeGoals = await goalStatusWorklist.read();

  let updatedCount = 0;
  let statusChanges = 0;
  let skipped = 0;
  let failed = 0;
  const todayFor = householdDates();

  for (const goal of activeGoals) {
    try {
      // The household's calendar date, never the host's or UTC's (NEW-15).
      const today = await todayFor(goal.householdId);
      if (today === null) {
        skipped += 1;
        continue;
      }
      const result = await recalculateGoal(goal.id, goal.householdId, today);
      if (result.updated) updatedCount += 1;
      if (result.statusChanged) statusChanges += 1;
    } catch (error) {
      if (isRunFenced(error)) throw error;
      failed += 1;
      logger.error("Goal status recalculation failed for a goal", { job: "goal-status", goalId: goal.id, error });
    }
  }

  logger.info("Goal status recalculation complete", {
    job: "goal-status", outcome: failed > 0 ? "partial_failure" : "success",
    totalGoals: activeGoals.length,
    updatedCount,
    statusChanges,
    skipped,
    failed,
  });

  return { totalGoals: activeGoals.length, updatedCount, statusChanges, skipped, failed };
}
