/**
 * Monthly Chart Widgets for Annual Dashboard
 *
 * Extracted from AnnualDashboard.tsx for maintainability.
 */

import React from "react";
import { isCurrencyCode } from "@shared/denomination";
import type { ReportsAnnualResponse } from "@shared/reports";
import {
  useReportsAnnual,
  useCurrentYearRange,
  useReportsDebt,
  useReportsNetWorthChanges,
} from "@/hooks/use-reports";
import { useDrillDown } from "@/hooks/use-drilldown";
import { TrendingWidget, type MonetaryTrendingDataPoint } from "./TrendingWidget";
import { AggregationLevel } from "./AggregationFilter";
import { monthRangeOf } from "./annualPeriods";
import { readElapsedMonths, startedAnnualMonths } from "./startedAnnualMonths";
import {
  formatNetWorthChange,
  netWorthChangeCoordinate,
  netWorthChangeLabel,
  readNetWorthChange,
} from "./netWorthChangePresentation";
import {
  INCOME_COLOR,
  EXPENSE_COLOR,
  NET_WORTH_COLOR,
  PRIMARY_CHART_COLOR,
} from "@/features/reports";

interface BaseWidgetProps {
  className?: string;
  onHide?: () => void;
  aggregation?: AggregationLevel;
}

function moneyPoint(label: unknown, raw: unknown, currency: unknown, periodStart?: string): MonetaryTrendingDataPoint {
  const point = { label: typeof label === "string" ? label : "", periodStart };
  if (!point.label || !isCurrencyCode(currency) || !raw || typeof raw !== "object" ||
      !("amount" in raw) || !("currency" in raw) || raw.currency !== currency ||
      typeof raw.amount !== "string" || !/^-?\d+(?:\.\d{1,2})?$/.test(raw.amount)) {
    return { ...point, value: null, money: null };
  }
  const coordinate = Number(raw.amount);
  return {
    ...point,
    value: Number.isFinite(coordinate) ? coordinate : null,
    money: { amount: raw.amount as `${number}`, currency },
  };
}

function monthlyTrend<Row>(input: Row[] | undefined, year: number, elapsedMonths: unknown,
  point: (row: Row | null) => MonetaryTrendingDataPoint) {
  const { rows, complete } = startedAnnualMonths(Array.isArray(input) ? input : [], year, elapsedMonths);
  const visible = elapsedMonths === undefined ? rows : rows.filter(row => row !== null);
  return { data: visible.map(point), average: complete ? undefined : null };
}

function annualTrendData(data: ReportsAnnualResponse | undefined, year: number, field: "income" | "expenses" | "netSavings") {
  return monthlyTrend(data?.monthly, year, readElapsedMonths(data),
    month => moneyPoint(month?.month, month?.[field], data?.baseCurrency, month?.periodStart));
}

function clickedMonth({ periodStart }: MonetaryTrendingDataPoint) {
  // R12.3: the clicked month's own dates, independent of the label or array index.
  return typeof periodStart === "string" && /^\d{4}-(?:0[1-9]|1[0-2])-01$/.test(periodStart)
    ? monthRangeOf(periodStart) : null;
}

export const IncomePerMonthWidget: React.FC<BaseWidgetProps> = (props) => {
  const { year } = useCurrentYearRange();
  const { drillDown } = useDrillDown();
  const { data, isLoading, error } = useReportsAnnual({ year });
  const trend = annualTrendData(data, year, "income");

  const handleBarClick = (datum: MonetaryTrendingDataPoint) => {
    const month = clickedMonth(datum);
    if (month) drillDown({ ...month, type: "income" });
  };

  return (
    <TrendingWidget
      {...props}
      title="Income per Month"
      description="Monthly income tracking"
      {...trend}
      isLoading={isLoading}
      error={error}
      color={INCOME_COLOR}
      avgColor={INCOME_COLOR}
      onBarClick={handleBarClick}
    />
  );
};

export const ExpensesPerMonthWidget: React.FC<BaseWidgetProps> = (props) => {
  const { year } = useCurrentYearRange();
  const { drillDown } = useDrillDown();
  const { data, isLoading, error } = useReportsAnnual({ year });
  const trend = annualTrendData(data, year, "expenses");

  const handleBarClick = (datum: MonetaryTrendingDataPoint) => {
    const month = clickedMonth(datum);
    if (month) drillDown({ ...month, type: "expense" });
  };

  return (
    <TrendingWidget
      {...props}
      title="Expenses per Month"
      description="Monthly spending tracking"
      {...trend}
      isLoading={isLoading}
      error={error}
      color={EXPENSE_COLOR}
      avgColor={EXPENSE_COLOR}
      onBarClick={handleBarClick}
    />
  );
};

export const SavingsPerMonthWidget: React.FC<BaseWidgetProps> = (props) => {
  const { year } = useCurrentYearRange();
  const { drillDown } = useDrillDown();
  const { data, isLoading, error } = useReportsAnnual({ year });
  const trend = annualTrendData(data, year, "netSavings");

  const handleBarClick = (datum: MonetaryTrendingDataPoint) => {
    const month = clickedMonth(datum);
    if (month) drillDown(month);
  };

  return (
    <TrendingWidget
      {...props}
      title="Net Savings per Month"
      description="Monthly income minus expenses"
      {...trend}
      isLoading={isLoading}
      error={error}
      color={NET_WORTH_COLOR}
      avgColor={NET_WORTH_COLOR}
      onBarClick={handleBarClick}
    />
  );
};

export const DebtPerMonthWidget: React.FC<BaseWidgetProps> = (props) => {
  const { from, to, year } = useCurrentYearRange();
  const { data, isLoading, error } = useReportsDebt({ from, to });
  const trend = monthlyTrend(data?.paymentTrend, year, readElapsedMonths(data),
    point => moneyPoint(point?.period, point?.amount, data?.range?.currency));
  return (
    <TrendingWidget
      {...props}
      title="Debt paid per Month"
      description="Monthly debt repayment"
      {...trend}
      isLoading={isLoading}
      error={error}
      color={PRIMARY_CHART_COLOR}
      avgColor="#9a3412"
    />
  );
};

export const NetWorthChangeWidget: React.FC<BaseWidgetProps> = (props) => {
  const { from, to } = useCurrentYearRange();
  const { data, isLoading, error } = useReportsNetWorthChanges({ from, to });
  const currency = data?.range?.currency;
  const periods = Array.isArray(data?.periods) ? data.periods : [];
  const trendingData = periods.map((period): MonetaryTrendingDataPoint => {
    const money = readNetWorthChange(period.change, currency);
    return { label: netWorthChangeLabel(period), value: netWorthChangeCoordinate(money), money };
  });
  const average = readNetWorthChange(data?.avgMonthlyChange, currency);
  const averageCoordinate = netWorthChangeCoordinate(average);

  return (
    <TrendingWidget
      {...props}
      title="Net Worth Change"
      description="Changes between recorded months"
      data={trendingData}
      isLoading={isLoading}
      error={error}
      color={({ value }) => value === null ? "transparent" : value < 0 ? EXPENSE_COLOR : NET_WORTH_COLOR}
      avgColor="#64748b"
      average={average && averageCoordinate !== null ? { value: averageCoordinate, label: "Avg/Month", money: average } : null}
      formatMoneyValue={formatNetWorthChange}
    />
  );
};
