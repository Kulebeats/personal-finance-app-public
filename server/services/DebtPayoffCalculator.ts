import { addCalendarMonths } from "./goal/goalCalendarDays";

export const PAYOFF_CONVENTIONS = {
  compoundingPeriod: "monthly" as const,
  dayCount: "30/360" as const,
  monthlyRate: (apr: number): number => apr / 100 / 12,
  maxTermMonths: 600,
  oneTimePaymentTiming: "immediate" as const,
  round: (amount: number): number => Number(amount.toFixed(2)),
};

export interface PaymentScheduleItem {
  month: number;
  interest: number;
  principal: number;
  balance: number;
}

export interface PayoffScenario {
  monthlyPayment: number;
  payoffDate: string | null;
  totalInterest: number;
  totalPayment: number;
  monthsToPayoff: number | null;
  /** Null when it was not compared, or when either plan never clears the debt. */
  interestSavedVsMinimum: number | null;
  schedule: PaymentScheduleItem[];
}

export interface StrategyDebt {
  id: string;
  balance: number;
  rate: number;
  minPayment: number;
}

export interface StrategyPayoff {
  debtId: string;
  payoffOrder: number;
  payoffDate: string | null;
}

/** Less than half a cent is rounding left over from the interest, not a balance. */
const isPaidOff = (balance: number): boolean => balance < 0.005;

/** Payoff dates count calendar months from `today`, the household's own date (NEW-15). */
export class DebtPayoffCalculator {
  calculatePayoff(
    balance: number,
    apr: number,
    monthlyPayment: number,
    oneTimePayment: number,
    today: string,
  ): PayoffScenario {
    const plan = this.simulatePayoff(balance, apr, monthlyPayment, oneTimePayment);
    return { ...plan, payoffDate: plan.monthsToPayoff === null ? null : addCalendarMonths(today, plan.monthsToPayoff) };
  }

  /** The payment schedule and totals, for callers that need no dates. */
  simulatePayoff(
    balance: number,
    apr: number,
    monthlyPayment: number,
    oneTimePayment: number = 0
  ): Omit<PayoffScenario, "payoffDate"> {
    const upfront = Math.min(balance, Math.max(0, oneTimePayment));
    let remaining = balance - upfront;
    let totalInterest = 0;
    let totalPayment = upfront;
    const schedule: PaymentScheduleItem[] = [];
    const monthlyRate = PAYOFF_CONVENTIONS.monthlyRate(apr);

    // A payment that does not beat the first month's interest never reduces the balance.
    const reducesBalance = monthlyPayment > remaining * monthlyRate;
    while (reducesBalance && !isPaidOff(remaining) && schedule.length < PAYOFF_CONVENTIONS.maxTermMonths) {
      const interest = remaining * monthlyRate;
      const owed = remaining + interest;
      const payment = Math.min(monthlyPayment, owed);
      remaining = owed - payment;
      totalInterest += interest;
      totalPayment += payment;

      schedule.push({
        month: schedule.length + 1,
        interest: PAYOFF_CONVENTIONS.round(interest),
        principal: PAYOFF_CONVENTIONS.round(payment - interest),
        balance: PAYOFF_CONVENTIONS.round(remaining),
      });
    }

    return {
      monthlyPayment,
      totalInterest: PAYOFF_CONVENTIONS.round(totalInterest),
      totalPayment: PAYOFF_CONVENTIONS.round(totalPayment),
      monthsToPayoff: isPaidOff(remaining) ? schedule.length : null,
      interestSavedVsMinimum: null,
      schedule,
    };
  }

  calculateScenarios(params: {
    balance: number;
    apr: number;
    minimumPayment: number;
    currentPayment: number;
    oneTimePayment?: number;
    today: string;
  }): {
    minimum: PayoffScenario;
    current: PayoffScenario;
    accelerated: PayoffScenario;
    aggressive: PayoffScenario;
  } {
    const minimum = this.calculatePayoff(
      params.balance,
      params.apr,
      params.minimumPayment,
      params.oneTimePayment ?? 0,
      params.today,
    );

    const current = this.calculatePayoff(
      params.balance,
      params.apr,
      params.currentPayment,
      params.oneTimePayment ?? 0,
      params.today,
    );

    const accelerated = this.calculatePayoff(
      params.balance,
      params.apr,
      Math.max(params.minimumPayment * 1.5, params.minimumPayment + 1),
      params.oneTimePayment ?? 0,
      params.today,
    );

    const aggressive = this.calculatePayoff(
      params.balance,
      params.apr,
      Math.max(params.minimumPayment * 2, params.minimumPayment + 1),
      params.oneTimePayment ?? 0,
      params.today,
    );

    const compared = (plan: PayoffScenario): PayoffScenario => ({
      ...plan,
      interestSavedVsMinimum: minimum.monthsToPayoff === null || plan.monthsToPayoff === null
        ? null
        : PAYOFF_CONVENTIONS.round(Math.max(0, minimum.totalInterest - plan.totalInterest)),
    });

    return {
      minimum: compared(minimum),
      current: compared(current),
      accelerated: compared(accelerated),
      aggressive: compared(aggressive),
    };
  }

  calculateRequiredPayment(
    balance: number,
    apr: number,
    months: number
  ): number {
    const monthlyRate = PAYOFF_CONVENTIONS.monthlyRate(apr);
    if (monthlyRate === 0) {
      return PAYOFF_CONVENTIONS.round(balance / months);
    }

    const payment =
      (balance * monthlyRate * Math.pow(1 + monthlyRate, months)) /
      (Math.pow(1 + monthlyRate, months) - 1);

    return PAYOFF_CONVENTIONS.round(payment);
  }

  /** Smallest balance first. */
  calculateSnowball(debts: StrategyDebt[], today: string): StrategyPayoff[] {
    return this.payOffInOrder([...debts].sort((a, b) => a.balance - b.balance), today);
  }

  /** Highest rate first. */
  calculateAvalanche(debts: StrategyDebt[], today: string): StrategyPayoff[] {
    return this.payOffInOrder([...debts].sort((a, b) => b.rate - a.rate), today);
  }

  /**
   * Every debt gets its minimum payment each month. What a cleared debt no longer needs goes to the
   * first debt still open, so a payment moves on only once it is free.
   */
  private payOffInOrder(debts: StrategyDebt[], today: string): StrategyPayoff[] {
    const monthlyBudget = debts.reduce((sum, debt) => sum + debt.minPayment, 0);
    const clearedIn = new Map<string, number>();
    let open = debts.filter((debt) => debt.balance > 0)
      .map(({ id, balance, rate, minPayment }) => ({ id, balance, rate, minPayment }));

    for (let month = 1; open.length > 0 && month <= PAYOFF_CONVENTIONS.maxTermMonths; month += 1) {
      let available = monthlyBudget;
      const afterMinimums = open.map((debt) => {
        const owed = debt.balance * (1 + PAYOFF_CONVENTIONS.monthlyRate(debt.rate));
        const payment = Math.min(owed, debt.minPayment);
        available -= payment;
        return { ...debt, balance: owed - payment };
      });
      const afterExtra = afterMinimums.map((debt) => {
        const payment = Math.min(debt.balance, Math.max(0, available));
        available -= payment;
        return { ...debt, balance: debt.balance - payment };
      });
      for (const debt of afterExtra) if (isPaidOff(debt.balance)) clearedIn.set(debt.id, month);
      open = afterExtra.filter((debt) => !isPaidOff(debt.balance));
    }

    return debts.map(({ id }, index) => {
      const months = clearedIn.get(id);
      return { debtId: id, payoffOrder: index + 1, payoffDate: months === undefined ? null : addCalendarMonths(today, months) };
    });
  }
}

export const debtPayoffCalculator = new DebtPayoffCalculator();
