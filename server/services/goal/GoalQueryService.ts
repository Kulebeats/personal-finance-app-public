import { and, desc, eq, sql } from "drizzle-orm";
import {
  accounts,
  goalAccountAssignments,
  goalActivityLog,
  goals,
  householdMembers,
  households,
  type Goal,
} from "@shared/schema";
import { calendarDaysBetween } from "@shared/household-calendar";
import { db } from "../../db";
import { Money, toMoneyDto } from "../../core/money";
import {
  calculateMonthlyProjection,
  calculatePercentComplete,
  calculateProjectedCompletion,
  calculateStatus,
  getGoalProgressAmount,
  getGoalProgressAmountMoney,
  getGoalTargetAmount,
  getGoalTargetAmountMoney,
} from "../goalCalculations";
import { debtPayoffCalculator } from "../DebtPayoffCalculator";
import { GoalBaseService } from "./GoalBaseService";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { isHouseholdRole } from "../../core/authz/capabilities";
import { visibleAccountPredicate } from "../../core/authz/transaction-visibility";
import { visibleGoalActivitySources } from "../../core/authz/goal-activity-visibility";
import { visibleGoalProgressSources } from "../../core/authz/goal-progress-visibility";
import { ForbiddenError } from "../../core/errors";
import { NotFoundError } from "../../utils/errorHandler";
import {
  isCompletedBelowTarget,
  readGoalsWithVisibility,
  withGoalReadSnapshot,
  type GoalReader,
  type GoalRowFilter,
  type ViewerGoal,
} from "./GoalViewerProgress";
import { calendarDaysForMonths, wholeCalendarMonthsBetween } from "./goalCalendarDays";
import { calendarClock, HouseholdCalendarUnavailable, readValuationDay } from "../householdCalendarToday";
import { householdGoalTotals } from "./goalSummaryTotals";
import type { TransactionType } from "../../utils/withTransaction";

type GoalListOptions = NonNullable<Parameters<GoalBaseService["getGoals"]>[1]>;

/** Status and completion filters on what this viewer may see: a hidden goal matches no status and is never completed. */
function matchesViewerFilters(goal: ViewerGoal<Goal>, options: GoalListOptions): boolean {
  if (options.status && goal.status !== options.status) return false;
  return options.includeCompleted === true || goal.isCompleted !== true;
}

/** A visible goal's remaining amount and percent complete, from its live progress. */
function remainingAndPercent(goal: Goal) {
  const current = new Money(goal.currentAmount);
  const remainingMoney = goal.type === "pay_down" ? current : new Money(goal.targetAmount).subtract(current);
  return {
    remaining: remainingMoney.isNegative() ? 0 : remainingMoney.toNumber(),
    percentComplete: calculatePercentComplete(goal),
  };
}

/**
 * A debt goal's projected interest, in the goal's own currency; null when it cannot be known,
 * because no rate or payment is recorded or the payment never clears the balance (NEW-35).
 * debtPayoffCalculator.simulatePayoff takes numbers (legacy boundary).
 */
function projectedInterestFor(goal: Goal): Money | null {
  const balance = new Money(goal.currentAmount).abs().toNumber();
  const apr = Number(goal.interestRate ?? 0); // Interest rate is a percentage, not currency
  const monthlyPaymentMoney = new Money(goal.monthlyPayment ?? 0);
  if (balance === 0) return Money.zero();
  if (goal.interestRate === null || !Number.isFinite(balance) || !Number.isFinite(apr) || monthlyPaymentMoney.isNegativeOrZero()) {
    return null;
  }
  const oneTimePayment = goal.oneTimePayment ? new Money(goal.oneTimePayment) : Money.zero();
  const scenario = debtPayoffCalculator.simulatePayoff(
    balance, apr, monthlyPaymentMoney.toNumber(), oneTimePayment.toNumber(),
  );
  return scenario.monthsToPayoff === null ? null : new Money(scenario.totalInterest);
}

/** Days to the target date on the household's calendar, 0 once it has passed; null without a date or a supported zone (NEW-15). */
async function daysUntilTarget(tx: TransactionType, householdId: string, targetDate: string | null, asOf: Date): Promise<number | null> {
  if (!targetDate) return null;
  try {
    const { ownDate } = await readValuationDay(tx, householdId, asOf);
    return Math.max(0, calendarDaysBetween(ownDate, targetDate));
  } catch (error) {
    if (error instanceof HouseholdCalendarUnavailable) return null;
    throw error;
  }
}

export class GoalQueryService extends GoalBaseService {
  /** Every goal is valued as of one instant; in one snapshot that is one household day (NEW-15). */
  private async readGoalProjections(reader: GoalReader, filter: GoalRowFilter, tx: TransactionType, asOf = calendarClock.now()) {
    const rows = await readGoalsWithVisibility(reader, filter, tx);
    const projections: Array<{ viewer: ViewerGoal<Goal>; valued: Goal | null }> = [];
    for (const { goal, visibility } of rows) {
      projections.push(await this.valueGoalForViewer(goal, visibility, tx, asOf));
    }
    return projections;
  }

  private async readGoalProjection(id: string, actor: HouseholdContext, tx: TransactionType, asOf?: Date) {
    const [projection] = await this.readGoalProjections(actor, { goalId: id }, tx, asOf);
    if (!projection) throw new NotFoundError("Goal not found");
    return projection;
  }

  async getGoalProgressForReport(householdId: string, userId: string | undefined, scope: string) {
    return withGoalReadSnapshot(async (tx) => {
      let reader: GoalReader = { householdId };
      if (userId !== undefined) {
        const [membership] = userId ? await tx.select({ role: householdMembers.role })
          .from(householdMembers)
          .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId)))
          .limit(1) : [];
        const role = membership?.role;
        if (!isHouseholdRole(role)) {
          throw new ForbiddenError("Access denied. You are not a member of this household.");
        }
        if (scope !== "mine" && role !== "owner" && role !== "admin") {
          throw new ForbiddenError("Household scope requires admin or owner role");
        }
        reader = { householdId, userId, role };
      }
      const asOf = calendarClock.now();
      const projections = await this.readGoalProjections(reader, { createdBy: scope === "mine" ? userId : undefined }, tx, asOf);
      const viewerGoals = projections.map(({ viewer }) => viewer);
      const usesCalendar = viewerGoals.some((goal) =>
        goal.type !== "pay_down" && goal.targetDate && goal.progressAvailability === "available");
      return {
        goals: viewerGoals,
        today: usesCalendar ? (await readValuationDay(tx, householdId, asOf)).ownDate : null,
      };
    });
  }

  /**
   * One goal as this viewer may see it, the row and the verdict from one read.
   * Every response that carries a goal, writes included, returns this (#235 M1).
   */
  async getViewerGoal(id: string, actor: HouseholdContext): Promise<ViewerGoal<Goal>> {
    return withGoalReadSnapshot(async (tx) => (await this.readGoalProjection(id, actor, tx)).viewer);
  }

  /** List for one viewer: hidden progress sources withhold the progress (FIN-01). */
  async getGoalsForViewer(actor: HouseholdContext, options: GoalListOptions = {}) {
    const projections = await withGoalReadSnapshot((tx) =>
      this.readGoalProjections(actor, { type: options.type, includeArchived: options.includeArchived }, tx));
    return projections.map(({ viewer }) => viewer).filter((goal) => matchesViewerFilters(goal, options));
  }

  async getGoalWithProgress(id: string, actor: HouseholdContext) {
    const { viewerGoal, goal, assignments, daysLeft } = await withGoalReadSnapshot(async (tx) => {
      const asOf = calendarClock.now();
      const { viewer, valued } = await this.readGoalProjection(id, actor, tx, asOf);
      const daysLeft = await daysUntilTarget(tx, actor.householdId, viewer.targetDate, asOf);
      const assignments = await tx
        .select({ assignment: goalAccountAssignments, account: accounts })
        .from(goalAccountAssignments)
        .innerJoin(goals, eq(goalAccountAssignments.goalId, goals.id))
        .innerJoin(accounts, eq(goalAccountAssignments.accountId, accounts.id))
        .where(and(eq(goals.id, viewer.id), eq(goals.householdId, actor.householdId), visibleAccountPredicate(actor)));
      return { viewerGoal: viewer, goal: valued, assignments, daysLeft };
    });
    const { remaining, percentComplete } = goal ? remainingAndPercent(goal) : { remaining: null, percentComplete: null };

    return {
      ...viewerGoal,
      percentComplete,
      remaining,
      daysLeft,
      assignments: assignments.map((row) => ({
        ...row.assignment,
        accountName: row.account.name,
        accountBalance: row.account.balance,
        accountCurrency: row.account.currency,
      })),
    };
  }

  async getProjection(id: string, actor: HouseholdContext) {
    return withGoalReadSnapshot(async (tx) => {
      const asOf = calendarClock.now();
      const { valued: goal } = await this.readGoalProjection(id, actor, tx, asOf);
      if (!goal) {
        return { availability: "unavailable" as const, monthlyProjection: null, projectedCompletionDate: null,
          status: null, monthsRemaining: null };
      }
      // NEW-15: calendar months from the household's calendar date, in Money.
      const { ownDate: today } = await readValuationDay(tx, actor.householdId, asOf);
      const hasForecast = !isCompletedBelowTarget(goal);
      const monthlyProjection = hasForecast ? calculateMonthlyProjection(goal, today) : null;
      const status = calculateStatus(goal, undefined, today);
      return {
        availability: "available" as const,
        monthlyProjection: monthlyProjection ? toMoneyDto(monthlyProjection, goal.currency) : null,
        projectedCompletionDate: hasForecast ? calculateProjectedCompletion(goal, today, monthlyProjection) : null,
        status,
        // A completed goal has no months left to its target date.
        monthsRemaining: goal.targetDate && status !== "completed" ? wholeCalendarMonthsBetween(today, goal.targetDate) : null,
      };
    });
  }

  async getSummary(actor: HouseholdContext) {
    const { householdId } = actor;
    // Totals, statuses and milestones aggregate progress, so a goal whose
    // sources are hidden from this viewer contributes only to the counts.
    // Rows and verdicts come from one read (one snapshot).
    // A-04 / A-30: only goals whose progress is shown are valued, and only they reach the totals.
    // NEW-15: goal values, the rates that total them and the milestones share one household day.
    const { valued, goalsList, currency, totals, today } = await withGoalReadSnapshot(async (tx) => {
      const day = await readValuationDay(tx, householdId);
      const valued = await this.readGoalProjections(actor, { includeArchived: false }, tx, day.asOf);
      const goalsList = valued.flatMap(({ valued: goal }) => (goal ? [goal] : []));
      // NEW-35: summary money is MoneyDto in the household currency.
      const [household] = await tx.select({ currency: households.currency }).from(households)
        .where(eq(households.id, householdId)).limit(1);
      const currency = household?.currency ?? "ZMW";
      // A-09: each goal is converted from its own currency; one with no rate is left out and counted.
      const totals = await householdGoalTotals(tx, goalsList, currency, householdId, day);
      return { valued, goalsList, currency, totals, today: day.ownDate };
    });
    const countByType = (type: Goal["type"]) => valued.filter(({ viewer }) => viewer.type === type).length;
    const dto = (value: Money) => toMoneyDto(value.toString(), currency);

    const saveUpGoals = goalsList.filter((g) => g.type === "save_up");
    const payDownGoals = goalsList.filter((g) => g.type === "pay_down");
    const investmentGoals = goalsList.filter((g) => g.type === "investment");

    const sumAmounts = (list: Goal[], field: "currentAmount" | "targetAmount") =>
      totals.sum(list, (g) => new Money(g[field]));

    const saveUpTotalSaved = sumAmounts(saveUpGoals, "currentAmount");
    const saveUpTotalTarget = sumAmounts(saveUpGoals, "targetAmount");
    // Calculate progress percentage using Money arithmetic, convert to number only at the end
    const overallProgress = saveUpTotalTarget.isZero()
      ? 0
      : Math.round(
          saveUpTotalSaved
            .divide(saveUpTotalTarget.toFullString())
            .multiply(100)
            .toNumber()
        );

    const payDownTotalDebt = totals.sum(payDownGoals, (g) => new Money(g.currentAmount).abs());
    // Assumed positive as per create logic
    const payDownTotalOriginal = totals.sum(payDownGoals, (g) =>
      new Money(g.originalBalance ? g.originalBalance : g.targetAmount));
    // Each goal's projected interest in its own currency, converted like the other totals.
    // One unknown amount leaves no total to state: counting it as zero would understate the cost.
    const interestByDebt = new Map(payDownGoals.map((g) => [g.id, projectedInterestFor(g)]));
    const isInterestKnown = payDownGoals.every((g) => !totals.isConvertible(g) || interestByDebt.get(g.id));
    const projectedInterest = isInterestKnown
      ? dto(totals.sum(payDownGoals, (g) => interestByDebt.get(g.id) ?? Money.zero()))
      : null;

    const recentActivity = await db
      .select({
        goalId: goalActivityLog.goalId,
        activityType: goalActivityLog.activityType,
        amount: goalActivityLog.amount,
        createdAt: goalActivityLog.createdAt,
        goalName: goals.name,
        goalCurrency: goals.currency,
        // In the same read: an amount on a goal whose progress is hidden is withheld (#235 M6).
        progressVisible: sql<boolean>`coalesce((${visibleGoalProgressSources(actor)}), false)`,
      })
      .from(goalActivityLog)
      .innerJoin(goals, eq(goalActivityLog.goalId, goals.id))
      .where(and(eq(goals.householdId, householdId), visibleGoalActivitySources(actor)))
      .orderBy(desc(goalActivityLog.createdAt))
      .limit(10);

    const milestonePercents = [25, 50, 75, 100];
    // Days away count real calendar months from the household's today, not 30-day months (NEW-15).
    const estimateMilestoneDays = (
      goal: Goal,
      milestonePercent: number,
      remainingToMilestone: number
    ): number | null => {
      if (goal.type === "pay_down") {
        const monthlyPaymentMoney = new Money(
          goal.monthlyPayment ?? goal.minimumPayment ?? 0
        );
        if (monthlyPaymentMoney.isNegativeOrZero()) {
          return null;
        }

        const balanceMoney = new Money(goal.currentAmount).abs();
        if (balanceMoney.isNegativeOrZero()) {
          return null;
        }

        const apr = Number(goal.interestRate ?? 0); // Interest rate is a percentage, not currency
        const oneTimePaymentMoney = goal.oneTimePayment
          ? new Money(goal.oneTimePayment)
          : Money.zero();

        // Convert to numbers at the boundary for debtPayoffCalculator (legacy API)
        const scenario = debtPayoffCalculator.simulatePayoff(
          balanceMoney.toNumber(),
          apr,
          monthlyPaymentMoney.toNumber(),
          oneTimePaymentMoney.toNumber()
        );
        if (scenario.schedule.length === 0) {
          return null;
        }

        const original = getGoalTargetAmount(goal);
        if (!Number.isFinite(original) || original <= 0) {
          return null;
        }

        const milestoneBalance = Math.max(
          0,
          original - (original * milestonePercent) / 100
        );
        const entry = scenario.schedule.find(
          (item) => item.balance <= milestoneBalance
        );
        if (!entry) {
          return null;
        }

        return calendarDaysForMonths(today, entry.month);
      }

      const monthlyProjection = goal.monthlyProjection
        ? new Money(goal.monthlyProjection)
        : calculateMonthlyProjection(goal, today);
      if (!monthlyProjection || monthlyProjection.isNegativeOrZero()) {
        return null;
      }

      // A ratio of two amounts (months), not money.
      const months = remainingToMilestone / monthlyProjection.toNumber();
      if (!Number.isFinite(months) || months < 0) {
        return null;
      }

      return calendarDaysForMonths(today, months);
    };

    const upcomingMilestones = goalsList
      .filter((goal) => !goal.isCompleted)
      .map((goal) => {
        // FIX: DATA-MONEY-CROSS-001 - Use Money throughout calculations
        const targetAmountMoney = getGoalTargetAmountMoney(goal);
        if (targetAmountMoney.isNegativeOrZero()) {
          return null;
        }

        const progressAmountMoney = getGoalProgressAmountMoney(goal);
        // Calculate percent using Money division
        const percentComplete = progressAmountMoney
          .divide(targetAmountMoney.toFullString())
          .multiply(100)
          .toNumber();
        const nextMilestone = milestonePercents.find(
          (milestone) => percentComplete < milestone
        );

        if (!nextMilestone) {
          return null;
        }

        // Calculate milestone amount and remaining using Money arithmetic
        const milestoneAmountMoney = targetAmountMoney.multiply(
          nextMilestone / 100
        );
        const remainingToMilestoneMoney =
          milestoneAmountMoney.subtract(progressAmountMoney);
        if (remainingToMilestoneMoney.isNegativeOrZero()) {
          return null;
        }

        // Convert to number only at legacy boundary (estimateMilestoneDays uses debtPayoffCalculator)
        const daysAway = estimateMilestoneDays(
          goal,
          nextMilestone,
          remainingToMilestoneMoney.toNumber()
        );

        if (daysAway === null) {
          return null;
        }

        return {
          goalId: goal.id,
          goalName: goal.name,
          milestone: `${nextMilestone}%`,
          daysAway,
        };
      })
      .filter(
        (
          item
        ): item is {
          goalId: string;
          goalName: string;
          milestone: string;
          daysAway: number;
        } => item !== null
      )
      .sort((a, b) => a.daysAway - b.daysAway)
      .slice(0, 5);

    return {
      saveUp: {
        total: countByType("save_up"),
        onTrack: saveUpGoals.filter((g) => g.status === "on_track").length,
        behind: saveUpGoals.filter((g) => g.status === "behind").length,
        atRisk: saveUpGoals.filter((g) => g.status === "at_risk").length,
        completed: saveUpGoals.filter((g) => g.status === "completed").length,
        totalSaved: dto(saveUpTotalSaved),
        totalTarget: dto(saveUpTotalTarget),
        overallProgress,
        // A-09: goals left out of these totals because their currency has no rate.
        excludedCount: totals.excludedCount(saveUpGoals),
      },
      payDown: {
        total: countByType("pay_down"),
        totalDebt: dto(payDownTotalDebt),
        totalPaid: dto(
          payDownTotalOriginal.subtract(payDownTotalDebt).isNegative()
            ? Money.zero()
            : payDownTotalOriginal.subtract(payDownTotalDebt)
        ),
        projectedInterest,
        onTrack: payDownGoals.filter((g) => g.status === "on_track").length,
        behind: payDownGoals.filter((g) => g.status === "behind").length,
        excludedCount: totals.excludedCount(payDownGoals),
      },
      investment: {
        total: countByType("investment"),
        totalSaved: dto(sumAmounts(investmentGoals, "currentAmount")),
        totalTarget: dto(sumAmounts(investmentGoals, "targetAmount")),
        excludedCount: totals.excludedCount(investmentGoals),
      },
      recentActivity: recentActivity.map((activity) => ({
        goalId: activity.goalId,
        goalName: activity.goalName,
        activityType: activity.activityType,
        amount: activity.amount === null || activity.progressVisible !== true
          ? null
          : toMoneyDto(activity.amount, activity.goalCurrency),
        createdAt: activity.createdAt?.toISOString() ?? null,
      })),
      upcomingMilestones,
    };
  }
}
