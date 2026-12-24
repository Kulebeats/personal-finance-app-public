import { and, eq, lt } from "drizzle-orm";
import { householdCalendarDate, householdMonthRange } from "@shared/household-calendar";
import { budgetPeriods, type Budget } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";

/**
 * NEW-16: which months a budget's recurring limit is known for. The rollover
 * projection reads by these rules and a limit edit saves by them, so that an
 * edit never destroys the proof of an earlier month. Every month here is a
 * month of the household's calendar, never the UTC month of a stamp.
 */
export type LimitEvidence = { amount: string | null; createdMonth: string; limitSinceMonth: string };
type StoredEvidence = Pick<Budget, "amount" | "createdMonth" | "limitSinceMonth"> & { createdAt: Date | string; updatedAt: Date | string };

/** What the row itself proves: the months stored with it, or for a row without
 * them its timestamps in the household's current zone. Work it out once per budget. */
export function limitEvidence(budget: StoredEvidence, zone: string): LimitEvidence {
  const monthOf = (stored: string | null, instant: Date | string) => (stored ?? householdCalendarDate(new Date(instant), zone)).slice(0, 7);
  return { amount: budget.amount, createdMonth: monthOf(budget.createdMonth, budget.createdAt),
    limitSinceMonth: monthOf(budget.limitSinceMonth, budget.updatedAt) };
}

/** The timestamps and months of a budget created at `at` in a household on `zone`. */
export function newBudgetEvidence(amount: string | null, at: Date, zone: string) {
  const month = householdMonthRange(at, zone).from;
  return { createdAt: at, updatedAt: at, createdMonth: month, limitSinceMonth: amount === null ? null : month };
}
export type NewBudgetEvidence = ReturnType<typeof newBudgetEvidence>;

/** The timestamp and month of a limit that takes effect at `at`. */
export function newLimitEvidence(at: Date, zone: string) {
  return { updatedAt: at, limitSinceMonth: householdMonthRange(at, zone).from };
}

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
export function firstLimitMonth({ amount, createdMonth }: LimitEvidence, periodStarts: readonly string[]): string | undefined {
  const earliest = periodStarts.map(start => start.slice(0, 7)).sort()[0];
  return amount === null ? earliest : [createdMonth, earliest ?? createdMonth].sort()[0];
}

/** Whether the recurring limit is known to have stood in `month` (YYYY-MM).
 * A later edit is not evidence of an earlier limit. */
export function provesLimitFor({ amount, limitSinceMonth }: LimitEvidence, month: string): boolean {
  return amount !== null && limitSinceMonth <= month;
}

/**
 * Saves the outgoing recurring limit for each month before the household month
 * of the edit (`editedAt` in `zone`) that the row still proves and that has no
 * saved period. Call it before the limit is replaced, in that transaction, with
 * the budget row locked, and write `newLimitEvidence` for the same `editedAt`.
 * An existing period is never changed. Returns the months it saved.
 */
export async function saveEarlierLimits(tx: TransactionType, budget: Budget, editedAt: Date, zone: string): Promise<string[]> {
  const { amount } = budget;
  if (amount === null) return [];
  const evidence = limitEvidence(budget, zone), editMonth = householdCalendarDate(editedAt, zone).slice(0, 7);
  const saved = await tx.select({ from: budgetPeriods.startDate, to: budgetPeriods.endDate }).from(budgetPeriods)
    .where(and(eq(budgetPeriods.budgetId, budget.id), lt(budgetPeriods.startDate, `${editMonth}-01`)));
  const months = monthsBefore(firstLimitMonth(evidence, saved.map(row => row.from)) ?? editMonth, editMonth)
    .filter(month => provesLimitFor(evidence, month.from.slice(0, 7)) && !saved.some(row => row.from <= month.to && row.to >= month.from));
  if (months.length === 0) return [];
  const rows = await tx.insert(budgetPeriods).values(months.map(month => ({
    budgetId: budget.id, startDate: month.from, endDate: month.to, budgetAmount: amount, currency: budget.currency,
  }))).onConflictDoNothing({ target: [budgetPeriods.budgetId, budgetPeriods.startDate, budgetPeriods.endDate] })
    .returning({ from: budgetPeriods.startDate });
  return rows.map(row => row.from.slice(0, 7)).sort();
}
