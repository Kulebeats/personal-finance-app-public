import type { MoneyDto } from "@shared/money";
import {
  DEFAULT_CUSTOM_CHART_PERIOD, canUseCustomChartMetric, customChartComparison, customChartGroup, isCustomComparisonYear,
  type CustomChartPeriod, type CustomChartQueryConfig, type ReportsCashflowResponse, type ReportsCustomResponse, type ReportsNetWorthResponse,
} from "@shared/reports";
import { ValidationError } from "../../core/errors";
import { Money } from "../../core/money";
import { db } from "../../db";
import { shiftCalendarDate } from "@shared/household-calendar";
import { addCalendarMonths } from "../../services/goal/goalCalendarDays";
import { householdToday, HouseholdCalendarUnavailable } from "../../services/householdCalendarToday";
import { moneyFromDto, percentOf } from "./moneyUtils";
import { monthOf, monthsBetween } from "./netWorthGaps";
import type { CashflowReportRepository } from "./CashflowReportRepository";
import type { NetWorthReportRepository } from "./NetWorthReportRepository";
import type Decimal from "decimal.js";
import { chartAmount, chartPercent, chartPoints, projectChartAmounts, type ChartRow } from "./customChartMoney";
import {
  cashflowComparisonValue, customChartComparisonFromPair, customChartNetWorth, customComparisonRanges,
  groupedComparisonValue, netWorthComparisonValue, readCustomCashflowPair, readCustomGroupedPair, type CustomChartSpendingReader,
} from "./customChartComparison";

const MAX_CHART_GROUPS = 25;

export type AnalyticsForecastContext = {
  getHouseholdCurrency: (householdId: string) => Promise<string>;
  getHouseholdToday?: (householdId: string) => Promise<string>;
  spending: CustomChartSpendingReader;
  cashflow: Pick<CashflowReportRepository, "getCashflow">;
  netWorth: Pick<NetWorthReportRepository, "getNetWorth"> & Partial<Pick<NetWorthReportRepository, "getNetWorthComparison">>;
};

/** How far into its month a date falls, up to 1 on the last day. */
function monthShare(date: string): number {
  const nextMonth = addCalendarMonths(monthOf(date) + "-01", 1);
  const lastDay = shiftCalendarDate(nextMonth, -1);
  return Number.parseInt(date.slice(8, 10), 10) / Number.parseInt(lastDay.slice(8, 10), 10);
}

/**
 * Net worth is captured daily, so each month's last capture stands for it, placed by its own date.
 * Counting captures as months would stretch a few days' change over the whole forecast.
 */
function monthlyBalances(captures: ReportsNetWorthResponse["series"][number]["data"], firstForecastMonth: string) {
  const lastOfMonth = new Map(captures.map((capture) => [monthOf(capture.x), capture]));
  const balances = [...lastOfMonth.values()];
  const firstDate = balances[0]?.x ?? firstForecastMonth;
  return {
    points: balances.map(({ x, y }) => ({ x: monthsBetween(firstDate, x) + monthShare(x), y })),
    // Each forecast month is valued at its end.
    firstX: monthsBetween(firstDate, firstForecastMonth) + 1,
  };
}

export async function getForecast(
  ctx: AnalyticsForecastContext,
  householdId: string,
  query: {
    metric: string;
    projectionMonths: number;
    baselineMonths?: number;
    confidenceLevel?: number;
    scope?: string;
    userId?: string;
  }
) {
  const {
    metric,
    projectionMonths,
    baselineMonths = 12,
    confidenceLevel = 0.95,
    scope = "household",
    userId,
  } = query;
  const currency = await ctx.getHouseholdCurrency(householdId);

  const householdDay = await householdToday(db, householdId).catch((error: unknown) => {
    if (error instanceof HouseholdCalendarUnavailable) return undefined;
    throw error;
  });
  let from: string;
  let to: string;
  if (householdDay !== undefined && metric !== "net-worth") {
    // Income and spending add up over a month, so only full months are history. The current month is the
    // first forecast month; its few days so far would otherwise read as a fall.
    const currentMonth = `${householdDay.slice(0, 7)}-01`;
    from = addCalendarMonths(currentMonth, -baselineMonths);
    to = shiftCalendarDate(currentMonth, -1);
  } else if (householdDay !== undefined) {
    from = addCalendarMonths(`${householdDay.slice(0, 7)}-01`, 1 - baselineMonths);
    to = householdDay;
  } else {
    // Preserve the date range for invalid saved zones. Each history reader still
    // decides whether it can serve its data, including stored net worth snapshots.
    const endDate = new Date();
    const startDate = new Date(endDate.getTime());
    startDate.setMonth(startDate.getMonth() - baselineMonths);
    from = startDate.toISOString().slice(0, 10);
    to = endDate.toISOString().slice(0, 10);
  }

  let dataPoints: Array<{ x: number; y: number }> = [];
  let firstForecastDay = householdDay;
  let firstX: number | undefined;
  let isPartialValue = false;
  const toNumber = (value?: MoneyDto) =>
    value ? moneyFromDto(value, currency).toNumber() : 0;

  if (metric === "net-worth") {
    const nwData = await ctx.netWorth.getNetWorth(householdId, {
      from,
      to,
      interval: "month",
      scope: scope as "household" | "mine",
      userId,
    });
    // This month already has a balance, so the forecast starts with the next one.
    firstForecastDay = addCalendarMonths(`${to.slice(0, 7)}-01`, 1);
    const monthly = monthlyBalances(nwData.series[0]?.data ?? [], firstForecastDay);
    dataPoints = monthly.points.map(({ x, y }) => ({ x, y: toNumber(y) }));
    firstX = monthly.firstX;
    isPartialValue = nwData.incomplete === true;
  } else if (
    metric === "expenses" ||
    metric === "income" ||
    metric === "net-savings"
  ) {
    const cashflowData = await ctx.cashflow.getCashflow(householdId, {
      from,
      to,
      interval: "month",
      scope: scope as "household" | "mine",
      userId,
    });

    dataPoints = cashflowData.series.map((s, i) => ({
      x: i,
      y:
        metric === "expenses"
          ? toNumber(s.expenses)
          : metric === "income"
          ? toNumber(s.income)
          : toNumber(s.savings),
    }));
  } else {
    const cashflowData = await ctx.cashflow.getCashflow(householdId, {
      from,
      to,
      interval: "month",
      scope: scope as "household" | "mine",
      userId,
    });
    dataPoints = cashflowData.series.map((s, i) => ({
      x: i,
      y: toNumber(s.savings),
    }));
  }

  const { generateForecast } = await import("../../utils/forecasting");
  const result = generateForecast(
    dataPoints,
    projectionMonths,
    confidenceLevel,
    firstForecastDay,
    // Every metric except these two is net worth or net savings, which can be negative.
    metric !== "income" && metric !== "expenses",
    firstX,
  );

  return {
    metric,
    baseline: result.baseline,
    // FIN-14: a total that leaves investments out says nothing about where net worth is heading.
    projection: isPartialValue ? [] : result.projection,
    confidenceLevel,
  };
}

function chartPeriodLabel(date: string, period: CustomChartPeriod, monthlyLabel: string): string {
  if (period === "monthly") return monthlyLabel;
  const year = date.slice(0, 4);
  if (period === "annual") return year;
  const monthIndex = Number(date.slice(5, 7)) - 1;
  return period === "biannual" ? `H${Math.floor(monthIndex / 6) + 1} ${year}` : `Q${Math.floor(monthIndex / 3) + 1} ${year}`;
}

function bucketChartCashflow(series: ReportsCashflowResponse["series"], period: CustomChartPeriod, currency: string) {
  const buckets = new Map<string, { label: string; income: Money; expenses: Money; savings: Money }>();
  const money = (value: MoneyDto) => new Money(chartAmount(value, currency), currency);
  for (const entry of series) {
    const label = chartPeriodLabel(entry.periodStart, period, entry.label);
    const previous = buckets.get(label);
    const income = money(entry.income);
    const expenses = money(entry.expenses);
    const savings = money(entry.savings);
    buckets.set(label, {
      label,
      income: previous ? previous.income.add(income) : income,
      expenses: previous ? previous.expenses.add(expenses) : expenses,
      savings: previous ? previous.savings.add(savings) : savings,
    });
  }
  return [...buckets.values()];
}

export async function executeCustomChart(
  ctx: AnalyticsForecastContext,
  householdId: string,
  body: {
    config: CustomChartQueryConfig;
    from: string;
    to: string;
    scope?: string;
    userId?: string;
  }
): Promise<ReportsCustomResponse> {
  const { config, from, to, scope = "household", userId } = body;
  if (!canUseCustomChartMetric(config.primaryMetric)) throw new ValidationError("Unsupported custom chart metric");
  const compare = config.showComparison === true;
  if (compare && !isCustomComparisonYear(from, to)) {
    throw new ValidationError("Last year comparison requires a full calendar year");
  }
  const groupBy = customChartGroup(config.primaryMetric, config.groupBy);
  if (config.groupBy && config.groupBy !== "none" && !groupBy) {
    throw new ValidationError("Only income and expenses can be grouped");
  }
  const secondaryMetric = customChartComparison(config.primaryMetric, groupBy, config.secondaryMetric);
  const period = config.period ?? DEFAULT_CUSTOM_CHART_PERIOD;
  const currency = await ctx.getHouseholdCurrency(householdId);
  const readToday = ctx.getHouseholdToday ?? ((id: string) => householdToday(db, id));
  const reader = { scope: scope as "household" | "mine", userId };
  // A value in another currency is a missing rate.
  const amount = (value?: MoneyDto | null) => chartAmount(value, currency);

  // Validate time window (max 36 months)
  const fromDate = new Date(from);
  const toDate = new Date(to);
  const monthsDiff =
    (toDate.getUTCFullYear() - fromDate.getUTCFullYear()) * 12 +
    (toDate.getUTCMonth() - fromDate.getUTCMonth());
  if (monthsDiff > 36) {
    throw new Error("Custom chart time window cannot exceed 36 months");
  }

  let rows: ChartRow[] = [];
  let breakdownTotal: Decimal | undefined;
  let savingsRateTotal: number | undefined;
  let comparison: ReportsCustomResponse["comparison"];

  if (groupBy) {
    const type: "income" | "expense" = config.primaryMetric === "income" ? "income" : "expense";
    const query = { from, to, groupBy, type, ...reader };
    const pair = compare ? await readCustomGroupedPair(householdId, query, ctx.spending, readToday) : undefined;
    const breakdown = pair ? pair.current : await ctx.spending.getSpendingBreakdown(householdId, query);
    if (pair) comparison = customChartComparisonFromPair(pair, config.primaryMetric, currency, groupedComparisonValue);

    // Max 25 buckets
    rows = breakdown.items.slice(0, MAX_CHART_GROUPS).map((item) => ({
      label: item.label,
      primary: amount(item.value),
      groupKey: item.entityId,
    }));
    breakdownTotal = amount(breakdown.total);
  } else {
    let seriesData: ChartRow[] = [];

    if (config.primaryMetric === "netWorth") {
      const today = compare ? await readToday(householdId) : await ctx.getHouseholdToday?.(householdId);
      const through = today && today < to ? today : to;
      const query = { from, to: through < from ? to : through, interval: "month" as const, ...reader };
      const ranges = compare && today ? customComparisonRanges({ from, to }, today) : null;
      const paired = ranges && ctx.netWorth.getNetWorthComparison
        ? await ctx.netWorth.getNetWorthComparison(householdId, query, ranges.previous)
        : null;
      const result = paired?.current ?? await ctx.netWorth.getNetWorth(householdId, query);
      const { metadata: netWorth, history } = customChartNetWorth(result, { from, to: through }, currency);
      const balances = new Map<string, ChartRow>();
      for (const { x, primary } of history) {
        const label = chartPeriodLabel(x, period, x);
        const key = period === "monthly" ? monthOf(x) : label;
        balances.set(key, { label, primary });
      }
      if (compare) {
        const previous = ranges && paired?.previous
          ? customChartNetWorth(paired.previous, ranges.previous, currency).metadata : null;
        comparison = customChartComparisonFromPair({ ranges, current: netWorth, previous }, config.primaryMetric, currency, netWorthComparisonValue);
      }
      const recorded = [...balances.values()];
      const latest = recorded.at(-1);
      return {
        config: { ...config, secondaryMetric },
        netWorth,
        ...(compare ? { comparison } : {}),
        ...(latest
          ? projectChartAmounts(recorded, { hasSecondary: false, total: latest.primary, currency })
          : { data: [], totals: { primary: 0 } }),
      };
    } else {
      const query = { from, to, interval: "month" as const, ...reader };
      const pair = compare ? await readCustomCashflowPair(householdId, query,
        (range, snapshot) => ctx.cashflow.getCashflow(householdId, { ...query, ...range }, snapshot)) : undefined;
      const cashflowData = pair ? pair.current : await ctx.cashflow.getCashflow(householdId, query);
      if (pair) comparison = customChartComparisonFromPair(pair, config.primaryMetric, currency, cashflowComparisonValue);
      if (config.primaryMetric === "savingsRate") {
        savingsRateTotal = cashflowData.totals.savingsRate;
      }

      const { series } = cashflowData;
      // Cashflow orders started months first, including the current partial month.
      const elapsedMonths = cashflowData.range?.elapsedPeriods ?? series.length;
      seriesData = bucketChartCashflow(series.slice(0, elapsedMonths), period, currency).map((s) => {
        let primary: Decimal;
        switch (config.primaryMetric) {
          case "income":
            primary = s.income.amount;
            break;
          case "expenses":
            primary = s.expenses.amount;
            break;
          case "netSavings":
          case "savings":
            primary = s.savings.amount;
            break;
          case "savingsRate":
            primary = chartPercent(percentOf(s.savings, s.income));
            break;
          default:
            throw new ValidationError("Unsupported custom chart metric");
        }

        let secondary: Decimal | undefined;
        switch (secondaryMetric) {
          case "income":
            secondary = s.income.amount;
            break;
          case "expenses":
            secondary = s.expenses.amount;
            break;
          case "savings":
            secondary = s.savings.amount;
            break;
        }

        return { label: s.label, primary, secondary };
      });
    }

    rows = seriesData;
  }

  return {
    chartId: config.name ? undefined : undefined,
    config: { ...config, secondaryMetric },
    ...(compare ? { comparison } : {}),
    ...(savingsRateTotal === undefined
      ? projectChartAmounts(rows, {
        hasSecondary: !!secondaryMetric, total: breakdownTotal, currency: config.primaryMetric === "savingsRate" ? undefined : currency,
      })
      : { data: chartPoints(rows), totals: { primary: savingsRateTotal } }),
  };
}
