import Decimal from "decimal.js";
import type { AnnualComparedFigure, AnnualNetWorth, ReportsAnnualResponse, ReportsNetWorthResponse } from "@shared/reports";
import { Money } from "../../core/money";
import { moneyFromDto, toMoneyDtoSafe } from "./moneyUtils";

/** One year's compared amounts; null when nothing was recorded to compare. */
export type AnnualFigures = Readonly<Record<AnnualComparedFigure, Money | null>>;

/** The change as a share of last year's size, so a smaller debt reads as a rise. Null without a basis. */
function changePct(current: Money | null, previous: Money | null): number | null {
  if (!current || !previous || previous.amount.isZero()) return null;
  return current.subtract(previous).amount.div(previous.amount.abs()).times(100)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

/** The same day of another year; 28 February stands in for a 29 February that year does not have. */
export function sameDayInYear(year: number, date: string): string {
  const isLeapYear = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
  const monthDay = date.slice(5);
  return `${year}-${monthDay === "02-29" && !isLeapYear ? "02-28" : monthDay}`;
}

/**
 * The latest net worth dated inside the period. Null when some assets could not be valued, and when the
 * report has only today's value and today is outside the period: that value is not the period's.
 */
export function netWorthInPeriod(report: ReportsNetWorthResponse, period: { from: string; to: string }, currency: string): Money | null {
  const last = report.series[0]?.data.at(-1);
  if (!last || report.incomplete || last.x < period.from || last.x > period.to) return null;
  return moneyFromDto(last.y, currency);
}

/** What the report may show as the period's net worth, and how it knows. */
export function annualNetWorth(report: ReportsNetWorthResponse, period: { from: string; to: string }, currency: string): AnnualNetWorth {
  const points = (report.series[0]?.data ?? []).filter(({ x }) => x >= period.from && x <= period.to);
  const first = points[0], last = points.at(-1);
  if (!first || !last) return { status: "not_recorded", asOf: null, value: null, change: null };
  if (report.incomplete) return { status: "incomplete", asOf: null, value: null, change: null };
  const value = moneyFromDto(last.y, currency);
  const live = report.historyCoverage === "current_only";
  const change = !live && first.x < last.x
    ? { from: first.x, amount: toMoneyDtoSafe(value.subtract(moneyFromDto(first.y, currency)), currency) } : null;
  return {
    status: live ? "live" : "recorded", asOf: last.x,
    value: toMoneyDtoSafe(value, currency), change,
  };
}

export function compareAnnualFigures(current: AnnualFigures, previous: AnnualFigures,
  previousRange: { from: string; to: string }): NonNullable<ReportsAnnualResponse["comparison"]> {
  const pct = (figure: AnnualComparedFigure) => changePct(current[figure], previous[figure]);
  const figures = ["income", "expenses", "savingsContributions", "netSavings", "debtPaid", "netWorth"] as const;
  return {
    incomeChangePct: pct("income") ?? 0,
    expensesChangePct: pct("expenses") ?? 0,
    savingsContributionsChangePct: pct("savingsContributions") ?? 0,
    netSavingsChangePct: pct("netSavings") ?? 0,
    debtPaidChangePct: pct("debtPaid") ?? 0,
    netWorthChangePct: pct("netWorth") ?? 0,
    noBasis: figures.filter((figure) => pct(figure) === null),
    previousRange,
  };
}
