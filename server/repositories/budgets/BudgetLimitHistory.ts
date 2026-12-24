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
/** The months (YYYY-MM) a date may fall in; the two are equal when it is known. */
export type MonthSpan = { earliest: string; latest: string };
export type LimitEvidence = { amount: string | null; created: MonthSpan; limitSince: MonthSpan };
type StoredEvidence = Pick<Budget, "amount" | "createdMonth" | "limitSinceMonth"> & { createdAt: Date | string; updatedAt: Date | string };

const HOUR_MS = 3_600_000;
/** Every civil time zone lies from UTC-12 to UTC+14. */
const FURTHEST_BEHIND_MS = 12 * HOUR_MS, FURTHEST_AHEAD_MS = 14 * HOUR_MS;

/** The stored month. A row without one has only a timestamp, and the zone the
 * household used then may not be today's: its month is known only when it is the
 * same in every zone. Migration 0070 fills rows by this rule and the audit log. */
function monthSpan(stored: string | null, instant: Date | string): MonthSpan {
  if (stored !== null) return { earliest: stored.slice(0, 7), latest: stored.slice(0, 7) };
  const at = new Date(instant).getTime(), monthAt = (ms: number) => new Date(ms).toISOString().slice(0, 7);
  return { earliest: monthAt(at - FURTHEST_BEHIND_MS), latest: monthAt(at + FURTHEST_AHEAD_MS) };
}

/** What the row itself proves. */
export function limitEvidence(budget: StoredEvidence): LimitEvidence {
  return { amount: budget.amount, created: monthSpan(budget.createdMonth, budget.createdAt),
    limitSince: monthSpan(budget.limitSinceMonth, budget.updatedAt) };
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
 * (month-only) has none before its earliest saved period. A saved period at or
 * before the earliest possible creation month settles an unknown one. */
export function firstLimitMonth({ amount, created }: LimitEvidence, periodStarts: readonly string[]): MonthSpan | undefined {
  const saved = periodStarts.map(start => start.slice(0, 7)).sort()[0];
  if (amount === null) return saved === undefined ? undefined : { earliest: saved, latest: saved };
  const orSaved = (month: string) => saved !== undefined && saved < month ? saved : month;
  return { earliest: orSaved(created.earliest), latest: orSaved(created.latest) };
}

/** Whether the recurring limit is known to have stood in `month` (YYYY-MM).
 * A later edit is not evidence of an earlier limit, nor is one that may be later. */
export function provesLimitFor({ amount, limitSince }: LimitEvidence, month: string): boolean {
  return amount !== null && limitSince.latest <= month;
}

/**
 * Saves the outgoing recurring limit for each month before the household month
 * of the edit (`editedAt` in `zone`) that the row still proves, in which the
 * budget certainly existed, and that has no saved period. Call it before the limit is replaced, in that transaction, with
 * the budget row locked, and write `newLimitEvidence` for the same `editedAt`.
 * An existing period is never changed. Returns the months it saved.
 */
export async function saveEarlierLimits(tx: TransactionType, budget: Budget, editedAt: Date, zone: string): Promise<string[]> {
  const { amount } = budget;
  if (amount === null) return [];
  const evidence = limitEvidence(budget), editMonth = householdCalendarDate(editedAt, zone).slice(0, 7);
  const saved = await tx.select({ from: budgetPeriods.startDate, to: budgetPeriods.endDate }).from(budgetPeriods)
    .where(and(eq(budgetPeriods.budgetId, budget.id), lt(budgetPeriods.startDate, `${editMonth}-01`)));
  const months = monthsBefore(firstLimitMonth(evidence, saved.map(row => row.from))?.latest ?? editMonth, editMonth)
    .filter(month => provesLimitFor(evidence, month.from.slice(0, 7)) && !saved.some(row => row.from <= month.to && row.to >= month.from));
  if (months.length === 0) return [];
  const rows = await tx.insert(budgetPeriods).values(months.map(month => ({
    budgetId: budget.id, startDate: month.from, endDate: month.to, budgetAmount: amount, currency: budget.currency,
  }))).onConflictDoNothing({ target: [budgetPeriods.budgetId, budgetPeriods.startDate, budgetPeriods.endDate] })
    .returning({ from: budgetPeriods.startDate });
  return rows.map(row => row.from.slice(0, 7)).sort();
}
