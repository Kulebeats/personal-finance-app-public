/**
 * Comparison Widgets for Annual Dashboard
 *
 * Extracted from AnnualDashboard.tsx for maintainability.
 */

import React, { useMemo } from "react";
import Decimal from "decimal.js";
import { TrendingUp } from "lucide-react";
import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type { ReportsAnnualResponse } from "@shared/reports";
import { NetWorthIncompleteNotice } from "@/components/dashboard/NetWorthIncompleteNotice";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { readNetWorthReport } from "@/features/reports/components/netWorthReportData";
import {
  useReportsAnnual,
  useCurrentYearRange,
  useReportsNetWorth,
} from "@/hooks/use-reports";
import { useDrillDown } from "@/hooks/use-drilldown";
import { ComparisonWidget, type ComparisonDataPoint } from "./ComparisonWidget";
import { groupByPeriod, sumField } from "./annualPeriods";
import { readBreakdownMoney } from "./breakdownMoney";
import { readElapsedMonths, startedAnnualMonths } from "./startedAnnualMonths";
import { toMoneyNumber } from "@/lib/money";
import { AggregationLevel } from "./AggregationFilter";
import { WidgetCard, type ChartType } from "./shared/WidgetCard";
import { useReportMoney } from "./useReportMoney";
import {
  INCOME_COLOR,
  EXPENSE_COLOR,
  NET_WORTH_COLOR,
} from "@/features/reports";

interface BaseWidgetProps {
  className?: string;
  onHide?: () => void;
  aggregation?: AggregationLevel;
}

const ReportDecimal = Decimal.clone({ precision: 40 });
const reportAmountPattern = /^-?\d+(?:\.\d+)?$/;

function readReportAmount(money: MoneyDto | null | undefined, currency?: string): Decimal | null {
  if (
    !money || !isCurrencyCode(money.currency) ||
    (currency !== undefined && money.currency !== currency) ||
    typeof money.amount !== "string" || !reportAmountPattern.test(money.amount)
  ) return null;
  return new ReportDecimal(money.amount);
}

function chartCoordinate(amount: Decimal | null): number | null {
  const coordinate = amount?.toNumber();
  return coordinate !== undefined && Number.isFinite(coordinate) ? coordinate : null;
}

function comparisonMonths(data: ReportsAnnualResponse | undefined, year: number) {
  const months = Array.isArray(data?.monthly) ? data.monthly : [];
  const elapsedMonths = readElapsedMonths(data);
  if (elapsedMonths === undefined) return months;
  if (elapsedMonths === 0) return [];
  const started = startedAnnualMonths(months, year, elapsedMonths);
  return started.complete ? started.rows.filter(row => row !== null) : null;
}

function MonthlyComparisonUnavailable({ title, className, onHide }: BaseWidgetProps & { title: string }) {
  return (
    <WidgetCard title={title} className={className} onHide={onHide} icon={<TrendingUp className="h-4 w-4 text-primary" />}>
      <p className="flex min-h-[280px] items-center justify-center text-sm text-muted-foreground">
        Monthly data unavailable for this period.
      </p>
    </WidgetCard>
  );
}

export const IncomeVsExpensesComparisonWidget: React.FC<BaseWidgetProps> = (
  props,
) => {
  const { year } = useCurrentYearRange();
  const { drillDown } = useDrillDown();
  const { data, isLoading, error } = useReportsAnnual({ year });
  const grouping = props.aggregation === "quarterly" ? "quarterly" : "monthly";
  const title = `Income vs Expenses (${grouping === "quarterly" ? "Quarterly" : "Monthly"})`;

  // R12.3: drill into the clicked period by its own dates, never its label.
  const handleBarClick = (datum: ComparisonDataPoint) => {
    if (typeof datum.periodStart === "string" && typeof datum.periodEnd === "string") {
      drillDown({ from: datum.periodStart, to: datum.periodEnd });
    }
  };

  const compData = useMemo((): ComparisonDataPoint[] | null => {
    const months = comparisonMonths(data, year);
    if (months === null) return null;
    const baseCurrency = data?.baseCurrency;
    const currency = baseCurrency === undefined && readElapsedMonths(data) === undefined
      ? months[0]?.income?.currency
      : baseCurrency;
    if (months.some(month => !readBreakdownMoney(month?.income, currency) || !readBreakdownMoney(month?.expenses, currency))) {
      return null;
    }
    return groupByPeriod(months, grouping).map((bucket) => {
      const income = sumField(bucket, (m) => m.income);
      const expenses = sumField(bucket, (m) => m.expenses);
      return {
        label: grouping === "monthly" ? bucket.rows[0].month : bucket.label,
        periodStart: bucket.periodStart,
        periodEnd: bucket.periodEnd,
        primary: toMoneyNumber(income),
        secondary: toMoneyNumber(expenses),
        primaryMoney: income,
        secondaryMoney: expenses,
      };
    });
  }, [data, grouping, year]);

  if (compData === null && !isLoading && !error) return <MonthlyComparisonUnavailable {...props} title={title} />;

  return (
    <ComparisonWidget
      {...props}
      title={title}
      description="Comparison trend over time"
      data={compData ?? []}
      primaryKey="Income"
      secondaryKey="Expenses"
      isLoading={isLoading}
      error={error}
      primaryColor={INCOME_COLOR}
      secondaryColor={EXPENSE_COLOR}
      onBarClick={handleBarClick}
    />
  );
};

export const IncomeVsSavedComparisonWidget: React.FC<BaseWidgetProps> = (
  props,
) => {
  const { year } = useCurrentYearRange();
  const { data, isLoading, error } = useReportsAnnual({ year });

  const compData = useMemo((): ComparisonDataPoint[] | null => {
    if (!data) return [];
    const months = comparisonMonths(data, year);
    if (months === null) return null;
    const { baseCurrency } = data;
    const coordinate = (money: MoneyDto | undefined) => {
      if (!money || !isCurrencyCode(baseCurrency) || money.currency !== baseCurrency ||
          typeof money.amount !== "string" || !/^-?\d+(?:\.\d{1,2})?$/.test(money.amount)) return null;
      const value = Number(money.amount);
      return Number.isFinite(value) ? value : null;
    };

    return months.map((month) => {
      const primary = coordinate(month?.income);
      const secondary = coordinate(month?.netSavings);
      return {
        label: month?.month ?? "",
        primary,
        secondary,
        primaryMoney: primary === null ? undefined : month.income,
        secondaryMoney: secondary === null ? undefined : month.netSavings,
      };
    });
  }, [data, year]);

  if (compData === null && !isLoading && !error) return <MonthlyComparisonUnavailable {...props} title="Income vs Net Savings" />;

  return (
    <ComparisonWidget
      {...props}
      title="Income vs Net Savings"
      description="Monthly income and net savings (income minus expenses)"
      data={compData ?? []}
      primaryKey="Income"
      secondaryKey="Net Savings"
      isLoading={isLoading}
      error={error}
      primaryColor={INCOME_COLOR}
      secondaryColor="#3b82f6"
    />
  );
};

export const DebtToIncomeComparisonWidget: React.FC<BaseWidgetProps> = (
  props,
) => {
  const { year } = useCurrentYearRange();
  const { data, isLoading, error } = useReportsAnnual({ year });

  const compData = useMemo(() => {
    const months = comparisonMonths(data, year);
    if (months === null) return null;
    return months.map((month) => {
      const income = readReportAmount(month.income, data?.baseCurrency);
      const debtPaid = readReportAmount(month.debtPaid, month.income?.currency);
      const percent = income?.gt(0) && debtPaid ? debtPaid.times(100).dividedBy(income) : null;
      const primary = chartCoordinate(percent);
      return {
        label: month.month,
        primary,
        primaryPercent: primary === null ? undefined : percent?.toFixed(1, Decimal.ROUND_HALF_UP),
        secondary: 36, // Healthy DTI threshold
      };
    });
  }, [data, year]);

  if (compData === null && !isLoading && !error) return <MonthlyComparisonUnavailable {...props} title="DTI Trend" />;

  return (
    <ComparisonWidget
      {...props}
      title="DTI Trend"
      description="Debt-to-Income ratio over time"
      data={compData ?? []}
      primaryKey="DTI (%)"
      secondaryKey="Healthy Limit (36%)"
      isLoading={isLoading}
      error={error}
      primaryColor="#f97316"
      secondaryColor="#64748b"
      unit="percent"
      defaultChartType="line"
    />
  );
};

export const NetWorthTrendWidget: React.FC<BaseWidgetProps> = (props) => {
  const { from, to } = useCurrentYearRange();
  const range = { from, to, interval: "month" } as const;
  const query = useReportsNetWorth(range);
  const formatMoney = useReportMoney();
  const [chartType, setChartType] = React.useState<ChartType>("area");
  const paused = query.fetchStatus === "paused";
  const loading = query.isLoading || query.isFetching;
  const report = paused || loading || query.error ? null : readNetWorthReport(query.data, range);

  if (report && !report.currentOnly && !report.incomplete) {
    return (
      <ComparisonWidget
        {...props}
        title="Net Worth Trend"
        description="Your total net worth over time"
        data={report.points.map(({ x, value, money }) => ({
          label: x,
          primary: value,
          primaryMoney: money,
        }))}
        primaryKey="Net Worth"
        primaryColor={NET_WORTH_COLOR}
        chartMode={{ value: chartType, onChange: setChartType }}
      />
    );
  }

  return (
    <WidgetCard
      title="Net Worth Trend"
      className={props.className}
      onHide={props.onHide}
      icon={<TrendingUp className="h-4 w-4 text-primary" />}
    >
      {paused || loading ? (
        <p role="status" className="flex min-h-[280px] items-center justify-center text-sm text-muted-foreground">
          {paused ? "Connect to load net worth." : "Loading net worth…"}
        </p>
      ) : report?.currentOnly ? (
        <div className="space-y-3">
          <NetWorthIncompleteNotice incomplete={report.incomplete} omittedValuations={report.omittedValuations} />
          <div>
            <p className="text-sm text-muted-foreground">
              Current valuation only{report.incomplete ? " (partial)" : ""} as of{" "}
              <time dateTime={report.date}>{report.date}</time>
            </p>
            <p className="text-2xl font-semibold tabular-nums [overflow-wrap:anywhere]">{formatMoney(report.latest)}</p>
          </div>
          <p className="text-sm text-muted-foreground">No snapshots are available for this view.</p>
          {report.outsideRange && (
            <p className="text-sm text-muted-foreground">The current valuation falls outside the selected period.</p>
          )}
        </div>
      ) : (
        <WidgetErrorState
          title="Unable to load net worth"
          message="Net worth data is unavailable for this period."
          onRetry={() => { void query.refetch({ cancelRefetch: false }); }}
          className="border-none shadow-none"
        />
      )}
    </WidgetCard>
  );
};
