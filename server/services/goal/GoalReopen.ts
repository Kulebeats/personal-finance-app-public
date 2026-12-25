import { and, eq } from "drizzle-orm";
import { goals, type Goal } from "@shared/schema";
import { Money } from "../../core/money";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { lockAccountHousehold } from "../../repositories/AccountCreationGrant";
import { goalRepository } from "../../repositories/GoalRepository";
import { ConflictError, NotFoundError } from "../../utils/errorHandler";
import { withTransaction } from "../../utils/withTransaction";
import { businessAuditService } from "../BusinessAuditService";
import { goalActivityLogService } from "../GoalActivityLogService";
import { buildGoalBalanceUpdate } from "../goalCalculations";
import { householdToday } from "../householdCalendarToday";
import { HIDDEN_GOAL_WRITE_REFUSAL } from "./GoalProgressSources";
import { readGoalSourceVisibility } from "./GoalViewerProgress";
import type { GoalAuditRequest } from "./GoalWriteAudit";

/**
 * Undoes "Mark complete": the goal counts progress again, with the status and
 * forecast its current progress gives. Progress itself does not change. A goal
 * that reached its target completed by its progress, so it stays completed.
 */
export async function reopenGoal(id: string, actor: HouseholdContext, audit: GoalAuditRequest): Promise<Goal> {
  const { householdId, userId } = actor;
  return withTransaction(async (tx) => {
    // Household first: the audit FK lock order (FIN-13, see GoalWriteAudit).
    await lockAccountHousehold(tx, householdId);
    const [goal] = await tx.select().from(goals)
      .where(and(eq(goals.id, id), eq(goals.householdId, householdId)))
      .for("update").limit(1);
    if (!goal) throw new NotFoundError("Goal not found");
    // The same answer as completing it (#235 R2-5): the refusals below follow the progress.
    if ((await readGoalSourceVisibility(actor, [id], tx)).get(id)?.progressVisible !== true) {
      throw new ConflictError(HIDDEN_GOAL_WRITE_REFUSAL);
    }
    if (goal.isArchived) throw new ConflictError("Restore this goal before you reopen it");
    if (!goal.isCompleted) throw new ConflictError("This goal is not completed");

    const reopened = buildGoalBalanceUpdate(
      { ...goal, isCompleted: false, completedAt: null },
      new Money(goal.currentAmount, goal.currency),
      await householdToday(tx, householdId),
    );
    if (reopened.isCompleted) throw new ConflictError("This goal has reached its target, so it stays completed");

    const updated = await goalRepository.update(id, householdId, reopened, tx);
    if (!updated) throw new NotFoundError("Goal not found");
    await goalActivityLogService.log({ goalId: id, activityType: "goal_reopened", metadata: null, createdBy: userId, tx });
    await businessAuditService.logUpdate({
      userId, householdId, entityId: id, entityType: "goal",
      oldValue: { status: goal.status, isCompleted: true },
      newValue: { status: updated.status, isCompleted: false },
      metadata: { operation: "reopenGoal" },
      ipAddress: audit.ipAddress,
      tx,
    });
    return updated;
  });
}
