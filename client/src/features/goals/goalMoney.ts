import { isParsableMoneyString } from "@/lib/money";
import type { MoneyValue } from "@shared/money";
import type { Goal } from "./types";

type GoalAmounts = Pick<Goal, "targetAmount" | "currentAmount" | "monthlyProjection" |
  "originalBalance" | "minimumPayment" | "monthlyPayment" | "oneTimePayment">;
type AmountField = keyof GoalAmounts;
type WireAmounts = { [Field in keyof GoalAmounts]: MoneyValue | number | null };

export type GoalWire<T extends Goal = Goal> = Omit<T, AmountField> & WireAmounts;

function nativeAmount(value: MoneyValue | number | null | undefined, currency: string) {
  if (value == null) return value;
  if (typeof value === "object" && value.currency !== currency) return null;
  const amount = typeof value === "object" ? value.amount : value;
  return isParsableMoneyString(amount) ? String(amount) : null;
}

/** Keep goal-scale amounts exact for drafts and leave the viewer's withheld values in place. */
export function normalizeGoal<T extends GoalWire>(goal: T): Omit<T, AmountField> & GoalAmounts {
  const { currency } = goal;
  return {
    ...goal,
    targetAmount: nativeAmount(goal.targetAmount, currency) ?? null,
    currentAmount: nativeAmount(goal.currentAmount, currency) ?? null,
    monthlyProjection: nativeAmount(goal.monthlyProjection, currency),
    originalBalance: nativeAmount(goal.originalBalance, currency),
    minimumPayment: nativeAmount(goal.minimumPayment, currency),
    monthlyPayment: nativeAmount(goal.monthlyPayment, currency),
    oneTimePayment: nativeAmount(goal.oneTimePayment, currency),
  };
}

export function normalizeGoalResult<T extends { goal: GoalWire }>(result: T): Omit<T, "goal"> & { goal: Goal } {
  const { goal, ...fields } = result;
  return { ...fields, goal: normalizeGoal(goal) };
}
