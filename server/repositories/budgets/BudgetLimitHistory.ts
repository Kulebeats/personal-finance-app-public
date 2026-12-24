import { and, eq, lt } from "drizzle-orm";
import { budgetPeriods, type Budget } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";

/**
 * NEW-16: which months a budget's recurring limit is known for. The rollover
 * projection reads by these rules and a limit edit saves by them, so that an
 * edit never destroys the proof of an earlier month.
 */
type LimitRow = { amount: string | null; createdAt: Date | string; updatedAt: Date | string };
const monthOf = (instant: Date | string) => new Date(instant).toISOString().slice(0, 7);

export function monthBounds(year: number, month: number) {
  return { from: new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10), to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
}

/** Every month from `anchor` up to, not including, `until` (both YYYY-MM). */
export function monthsBefore(anchor: string, until: string) {
  const months: Array<ReturnType<typeof monthBounds>> = [];
  for (const cursor = new Date(`${anchor}-01T00:00:00Z`); cursor.toISOString().slice(0, 7) < until; cursor.setUTCMonth(cursor.getUTCMonth() + 1)) {
    months.push(monthBounds(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1));
  }
  return months;
}

/** The first month with a limit. R5-03: a budget with no recurring default
 * (month-only) has none before its earliest saved period. */
export function firstLimitMonth(budget: LimitRow, periodStarts: readonly string[]): string | undefined {
  const born = monthOf(budget.createdAt), earliest = periodStarts.map(start => start.slice(0, 7)).sort()[0];
  return budget.amount === null ? earliest : [born, earliest ?? born].sort()[0];
}

/** Whether the recurring limit is known to have stood in `month` (YYYY-MM).
 * A later edit is not evidence of an earlier limit. */
export function provesLimitFor(budget: LimitRow, month: string): boolean {
  return budget.amount !== null && monthOf(budget.updatedAt) <= month;
}

/**
 * Saves the outgoing recurring limit for each month before `editMonth` (YYYY-MM)
 * that the row still proves and that has no saved period. Call it before the
 * limit is replaced, in that transaction, with the budget row locked. An
 * existing period is never changed. Returns the months it saved.
 */
export async function saveEarlierLimits(tx: TransactionType, budget: Budget, editMonth: string): Promise<string[]> {
  const { amount } = budget;
  if (amount === null) return [];
  const saved = await tx.select({ from: budgetPeriods.startDate, to: budgetPeriods.endDate }).from(budgetPeriods)
    .where(and(eq(budgetPeriods.budgetId, budget.id), lt(budgetPeriods.startDate, `${editMonth}-01`)));
  const months = monthsBefore(firstLimitMonth(budget, saved.map(row => row.from)) ?? editMonth, editMonth)
    .filter(month => provesLimitFor(budget, month.from.slice(0, 7)) && !saved.some(row => row.from <= month.to && row.to >= month.from));
  if (months.length === 0) return [];
  const rows = await tx.insert(budgetPeriods).values(months.map(month => ({
    budgetId: budget.id, startDate: month.from, endDate: month.to, budgetAmount: amount, currency: budget.currency,
  }))).onConflictDoNothing({ target: [budgetPeriods.budgetId, budgetPeriods.startDate, budgetPeriods.endDate] })
    .returning({ from: budgetPeriods.startDate });
  return rows.map(row => row.from.slice(0, 7)).sort();
}
