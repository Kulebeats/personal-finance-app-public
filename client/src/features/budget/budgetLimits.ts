import { subtractMoneyValues, sumMoneyValues } from "@/lib/money";
import type { BudgetCategory, BudgetGroup } from "./types";

/** Missing limits remain absent; zero is an explicitly configured limit. */
export function sumBudgetLimits(values: readonly (number | null | undefined)[]): number | null {
  const present = values.filter((value): value is number => value !== null && value !== undefined);
  return present.length ? sumMoneyValues(present).toNumber() : null;
}

export function groupBudgetLimit(group: BudgetGroup): number | null {
  if (group.budget !== undefined || group.isFlexible || group.isGroupBudget) {
    return group.budget ?? null;
  }
  return sumBudgetLimits(group.items.map(item => item.budget));
}

/** What a group brought in from earlier months, from the same budgets `groupBudgetLimit` counts. */
export function groupCarried(group: BudgetGroup): number {
  if (group.budget !== undefined || group.isFlexible || group.isGroupBudget) {
    return group.carried ?? 0;
  }
  return sumMoneyValues(group.items.map(item => item.carried)).toNumber();
}

export function sumCarried(groups: readonly BudgetGroup[]): number {
  return sumMoneyValues(groups.map(groupCarried)).toNumber();
}

/** The limit plus what was carried over, less spending. */
export function remainingBudget(limit: number | null, actual: number | null, carried = 0): number | null {
  return limit === null || actual === null
    ? null : subtractMoneyValues(sumMoneyValues([limit, carried]).toNumber(), actual).toNumber();
}

/** Says why `remaining` differs from the limit less spending; null when nothing was carried. */
export function carriedLabel(carried: number | undefined, format: (amount: number) => string): string | null {
  if (!carried) return null;
  return carried > 0 ? `Includes ${format(carried)} carried over` : `Less ${format(Math.abs(carried))} overspent earlier`;
}

export function groupActual(group: BudgetGroup): number {
  return group.actual ?? sumMoneyValues(group.items.map(item => item.actual)).toNumber();
}

export function isBudgetedCategory(item: BudgetCategory): boolean {
  return item.budget !== null || item.budgetId !== undefined || item.coverage !== undefined;
}
