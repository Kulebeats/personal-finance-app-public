import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type {
  AnnualNetWorth, CustomComparisonPeriod, ReportsCashflowResponse, ReportsCustomResponse,
  ReportsNetWorthResponse, ReportsSpendingBreakdownResponse,
} from "@shared/reports";
import { ConflictError } from "../../core/errors";
import { db } from "../../db";
import { householdToday } from "../../services/householdCalendarToday";
import { annualNetWorth, sameDayInYear } from "./annualComparison";
import { chartAmount } from "./customChartMoney";
import type { SpendingReportRepository } from "./SpendingReportRepository";
import type { DateRangeFilter, ReportSnapshot } from "./types";

type ComparisonRanges = { current: DateRangeFilter; previous: DateRangeFilter };
type ComparisonPair<T> = { ranges: ComparisonRanges | null; current: T; previous: T | null };
type ComparisonValue = Pick<CustomComparisonPeriod, "value" | "asOf">;

export type CustomChartSpendingReader = Pick<SpendingReportRepository, "getSpendingBreakdown">
  & Partial<Pick<SpendingReportRepository, "getSpendingBreakdownPair">>;

export function customComparisonRanges(range: DateRangeFilter, today: string): ComparisonRanges | null {
  const end = range.to < today ? range.to : today;
  const priorYear = Number(range.from.slice(0, 4)) - 1;
  if (end < range.from || priorYear < 0) return null;
  return {
    current: { from: range.from, to: end },
    previous: { from: `${String(priorYear).padStart(4, "0")}-01-01`, to: sameDayInYear(priorYear, end).padStart(10, "0") },
  };
}

export function readCustomCashflowPair(householdId: string, range: DateRangeFilter,
  read: (range: DateRangeFilter, snapshot: ReportSnapshot) => Promise<ReportsCashflowResponse>,
): Promise<ComparisonPair<ReportsCashflowResponse>> {
  return db.transaction(async tx => {
    const today = await householdToday(tx, householdId);
    const ranges = customComparisonRanges(range, today);
    const snapshot = { tx, today };
    const current = await read(range, snapshot);
    const previous = ranges && await read(ranges.previous, snapshot);
    return { ranges, current, previous };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function readCustomGroupedPair(householdId: string,
  query: Parameters<CustomChartSpendingReader["getSpendingBreakdown"]>[1],
  spending: CustomChartSpendingReader,
  getHouseholdToday: (id: string) => Promise<string>,
): Promise<ComparisonPair<ReportsSpendingBreakdownResponse>> {
  if (spending.getSpendingBreakdownPair) {
    const pair = await spending.getSpendingBreakdownPair(householdId, query,
      today => customComparisonRanges(query, today)?.previous ?? null);
    return { current: pair.current, previous: pair.previous, ranges: customComparisonRanges(query, pair.today) };
  }
  const ranges = customComparisonRanges(query, await getHouseholdToday(householdId));
  const current = await spending.getSpendingBreakdown(householdId, query);
  const previous = ranges && await spending.getSpendingBreakdown(householdId, { ...query, ...ranges.previous });
  return { ranges, current, previous };
}

export function customChartNetWorth(report: ReportsNetWorthResponse, range: DateRangeFilter, currency: string) {
  const points = (report.series[0]?.data ?? [])
    .filter(({ x }) => x >= range.from && x <= range.to)
    .sort((a, b) => a.x.localeCompare(b.x));
  const balances = report.incomplete ? [] : points.map(({ x, y }) => ({ x, primary: chartAmount(y, currency) }));
  const metadata = annualNetWorth({ ...report, series: [{ id: "Net Worth", data: points }] }, range, currency);
  return { metadata, history: report.historyCoverage === "current_only" ? [] : balances };
}

function assertComparisonCurrency(expected: string, actual: string) {
  if (!isCurrencyCode(expected) || actual !== expected) {
    throw new ConflictError("The household currency changed while this report was being prepared. Try again.");
  }
}

function comparisonMoney(value: MoneyDto, currency: string): ComparisonValue {
  assertComparisonCurrency(currency, value.currency);
  return { value };
}

export const groupedComparisonValue = (report: ReportsSpendingBreakdownResponse, _metric: string, currency: string): ComparisonValue =>
  comparisonMoney(report.total, currency);

export function cashflowComparisonValue(report: ReportsCashflowResponse, metric: string, currency: string): ComparisonValue {
  assertComparisonCurrency(currency, report.range.baseCurrency);
  if (metric === "savingsRate") {
    if (!Number.isFinite(report.totals.savingsRate)) throw new Error("Invalid savings rate for comparison");
    return { value: report.totals.savingsRate };
  }
  const amounts = report.elapsedTotals ?? report.totals;
  const value = metric === "income" ? amounts.income : metric === "expenses" ? amounts.expenses : amounts.savings;
  return comparisonMoney(value, currency);
}

export function netWorthComparisonValue(metadata: AnnualNetWorth, _metric: string, currency: string): ComparisonValue | null {
  if (metadata.status !== "recorded") return null;
  return { ...comparisonMoney(metadata.value, currency), asOf: metadata.asOf };
}

export function customChartComparisonFromPair<T>(pair: ComparisonPair<T>, metric: string, currency: string,
  readValue: (report: T, metric: string, currency: string) => ComparisonValue | null,
): NonNullable<ReportsCustomResponse["comparison"]> | null {
  if (!pair.ranges || !pair.previous) return null;
  const current = readValue(pair.current, metric, currency);
  const previous = readValue(pair.previous, metric, currency);
  if (!current || !previous) return null;
  return { metric, currency, current: { ...pair.ranges.current, ...current }, previous: { ...pair.ranges.previous, ...previous } };
}
