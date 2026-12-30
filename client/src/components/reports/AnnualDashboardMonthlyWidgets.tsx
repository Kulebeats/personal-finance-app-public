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
import { toMoneyNumber } from "@/lib/money";
import { AggregationLevel } from "./AggregationFilter";
import { monthRangeOf } from "./annualPeriods";
import { formatNetWorthChange, netWorthChangeLabel } from "./netWorthChangePresentation";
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

function annualTrendData(data: ReportsAnnualResponse | undefined, field: "income" | "expenses" | "savingsContributions") {
  const months = data?.monthly;
  return Array.isArray(months)
    ? months.map(month => moneyPoint(month?.month, month?.[field], data?.baseCurrency, month?.periodStart))
    : [];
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
  const trendingData = annualTrendData(data, "income");

  const handleBarClick = (datum: MonetaryTrendingDataPoint) => {
    const month = clickedMonth(datum);
    if (month) drillDown({ ...month, type: "income" });
  };

  return (
    <TrendingWidget
      {...props}
      title="Income per Month"
      description="Monthly income tracking"
      data={trendingData}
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
  const trendingData = annualTrendData(data, "expenses");

  const handleBarClick = (datum: MonetaryTrendingDataPoint) => {
    const month = clickedMonth(datum);
    if (month) drillDown({ ...month, type: "expense" });
  };

  return (
    <TrendingWidget
      {...props}
      title="Expenses per Month"
      description="Monthly spending tracking"
      data={trendingData}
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
  const trendingData = annualTrendData(data, "savingsContributions");

  const handleBarClick = (datum: MonetaryTrendingDataPoint) => {
    const month = clickedMonth(datum);
    if (month) drillDown(month);
  };

  return (
    <TrendingWidget
      {...props}
      title="Savings per Month"
      description="Monthly savings contributions"
      data={trendingData}
      isLoading={isLoading}
      error={error}
      color={NET_WORTH_COLOR}
      avgColor={NET_WORTH_COLOR}
      onBarClick={handleBarClick}
    />
  );
};

export const DebtPerMonthWidget: React.FC<BaseWidgetProps> = (props) => {
  const { from, to } = useCurrentYearRange();
  const { data, isLoading, error } = useReportsDebt({ from, to });
  const payments = data?.paymentTrend;
  const trendingData = Array.isArray(payments)
    ? payments.map(point => moneyPoint(point?.period, point?.amount, data?.range?.currency))
    : [];
  return (
    <TrendingWidget
      {...props}
      title="Debt paid per Month"
      description="Monthly debt repayment"
      data={trendingData}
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
  const trendingData = (data?.periods || []).map((m) => ({
    label: netWorthChangeLabel(m),
    value: toMoneyNumber(m.change),
  }));
  return (
    <TrendingWidget
      {...props}
      title="Net Worth Change"
      description="Changes between recorded months"
      data={trendingData}
      isLoading={isLoading}
      error={error}
      color={(d: { value: number }) =>
        d.value >= 0 ? NET_WORTH_COLOR : EXPENSE_COLOR
      }
      avgColor="#64748b"
      average={data?.avgMonthlyChange
        ? { value: toMoneyNumber(data.avgMonthlyChange), label: "Avg/Month" } : null}
      formatValue={(amount) => formatNetWorthChange(amount, data?.range?.currency)}
    />
  );
};
