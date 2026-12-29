import { ValidationError } from "../../utils/errorHandler";
import { db } from "../../db";
import { debtPayoffCalculator, type StrategyDebt } from "../DebtPayoffCalculator";
import { householdToday } from "../householdCalendarToday";
import { GoalContributionService } from "./GoalContributionService";
import { Money } from "../../core/money";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { readGoalSourceVisibility } from "./GoalViewerProgress";
import {
  calculateGoalProjection,
  type GoalProjectionCalculatorInput,
  type GoalProjectionCalculatorResult,
} from "./GoalProjectionCalculator";

export class GoalDebtService extends GoalContributionService {
  /**
   * Calculate payoff scenario for a pay-down goal.
   *
   * Note on precision: The debtPayoffCalculator is a legacy API that expects number inputs.
   * We convert Money to number at the boundary. This is acceptable here because:
   * 1. Interest calculations inherently involve approximations (monthly compounding, etc.)
   * 2. The results are projections, not actual financial transactions
   * 3. The calculator rounds results to 2 decimal places internally
   *
   * For actual balance updates, always use the Money class directly.
   *
   * The balance is the goal's progress, so a viewer who cannot see every
   * progress source gets null, as the other goal readers do (FIN-01).
   */
  async calculatePayoff(
    id: string,
    actor: HouseholdContext,
    data: { monthlyPayment: number; oneTimePayment?: number }
  ) {
    const goal = await this.getGoalById(id, actor.householdId);

    if (goal.type !== "pay_down") {
      throw new ValidationError(
        "Payoff calculations only apply to pay down goals"
      );
    }
    if (!(await this.isProgressVisible(actor, goal.id))) return null;

    // Convert to numbers at the boundary for debtPayoffCalculator (legacy API)
    // Use Money.abs() to ensure positive balance, then toNumber() for calculator
    const balanceMoney = new Money(goal.currentAmount).abs();
    const apr = Number(goal.interestRate ?? 0); // Interest rate is a percentage, not currency

    return debtPayoffCalculator.calculatePayoff(
      balanceMoney.toNumber(),
      apr,
      data.monthlyPayment,
      data.oneTimePayment ?? 0,
      await householdToday(db, actor.householdId),
    );
  }

  /**
   * Get multiple payoff scenarios for a pay-down goal.
   *
   * Returns four scenarios: minimum, current, accelerated, and aggressive payment plans.
   * See calculatePayoff() for notes on precision and visibility.
   */
  async getPayoffScenarios(id: string, actor: HouseholdContext) {
    const goal = await this.getGoalById(id, actor.householdId);

    if (goal.type !== "pay_down") {
      throw new ValidationError(
        "Payoff calculations only apply to pay down goals"
      );
    }
    if (!(await this.isProgressVisible(actor, goal.id))) return null;

    // Keep Money objects, convert to numbers only at the boundary for debtPayoffCalculator
    // This ensures precision is maintained until the final conversion
    const balanceMoney = new Money(goal.currentAmount).abs();
    const apr = Number(goal.interestRate ?? 0); // Interest rate is a percentage
    const minimumPaymentMoney = new Money(goal.minimumPayment ?? 0);
    const currentPaymentMoney = new Money(goal.monthlyPayment ?? 0);
    const oneTimePaymentMoney = goal.oneTimePayment
      ? new Money(goal.oneTimePayment)
      : Money.zero();

    return debtPayoffCalculator.calculateScenarios({
      balance: balanceMoney.toNumber(),
      apr,
      minimumPayment: minimumPaymentMoney.toNumber(),
      currentPayment: currentPaymentMoney.toNumber(),
      oneTimePayment: oneTimePaymentMoney.toNumber(),
      today: await householdToday(db, actor.householdId),
    });
  }

  private async isProgressVisible(actor: HouseholdContext, goalId: string): Promise<boolean> {
    const visibility = await readGoalSourceVisibility(actor, [goalId]);
    return visibility.get(goalId)?.progressVisible === true;
  }

  async calculateDebtStrategy(
    householdId: string,
    method: "snowball" | "avalanche",
    debts: StrategyDebt[],
  ) {
    const today = await householdToday(db, householdId);
    if (method === "snowball") {
      return debtPayoffCalculator.calculateSnowball(debts, today);
    }

    return debtPayoffCalculator.calculateAvalanche(debts, today);
  }

  /**
   * Standalone "what-if" investment growth projection (arbitrary
   * user-entered inputs, not tied to a saved goal). See
   * GoalProjectionCalculator for the math and precision notes.
   */
  calculateProjection(
    input: GoalProjectionCalculatorInput
  ): GoalProjectionCalculatorResult {
    return calculateGoalProjection(input);
  }
}
