import { useState, useMemo } from "react";
import { TrendingUp } from "lucide-react";
import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type { ReportsAnnualResponse } from "@shared/reports";
import { useReportsAnnual, useCurrentYearRange } from "@/hooks/use-reports";
import { WidgetCard } from "./shared/WidgetCard";
import { ChartTypeSwitcher, ChartType } from "./shared/ChartTypeSwitcher";
import { useFormatters } from "@/contexts/SettingsContext";
import { AggregationLevel } from "./AggregationFilter";
import { MonthlyTrendsChart } from "./MonthlyTrendsChart";
import { groupByPeriod, sumField, type PeriodBucket } from "./annualPeriods";

interface MonthlyTrendsWidgetProps {
  aggregation?: AggregationLevel;
  onHide?: () => void;
}

type AnnualMonth = ReportsAnnualResponse["monthly"][number];
const ANNUAL_AMOUNT = /^-?\d+(?:\.\d{1,2})?$/;

function sumTrendField(bucket: PeriodBucket<AnnualMonth>, currency: string, pick: (row: AnnualMonth) => MoneyDto) {
  if (!isCurrencyCode(currency) || !bucket.rows.every(row => {
    const value = pick(row);
    return value?.currency === currency && typeof value.amount === "string" && ANNUAL_AMOUNT.test(value.amount);
  })) return null;
  return sumField(bucket, pick);
}

export default function MonthlyTrendsWidget({
  aggregation = "monthly",
  onHide,
}: MonthlyTrendsWidgetProps) {
  const { year } = useCurrentYearRange();
  const { data, isLoading, error } = useReportsAnnual({ year });
  const [chartType, setChartType] = useState<ChartType>("bar");
  const { formatCurrency } = useFormatters();

  const buckets = useMemo(() => {
    if (!data || aggregation === "weekly" || aggregation === "custom") return [];
    return groupByPeriod(data.monthly ?? [], aggregation).map((bucket) => ({
      periodStart: bucket.periodStart,
      label: bucket.label,
      income: sumTrendField(bucket, data.baseCurrency, (m) => m.income),
      expenses: sumTrendField(bucket, data.baseCurrency, (m) => m.expenses),
      savings: sumTrendField(bucket, data.baseCurrency, (m) => m.savingsContributions),
    }));
  }, [data, aggregation]);

  const isEmpty = !isLoading && buckets.length === 0;

  return (
    <WidgetCard
      title={`${
        aggregation.charAt(0).toUpperCase() + aggregation.slice(1)
      } Trends`}
      description="Income vs Expenses vs Savings"
      icon={<TrendingUp className="h-4 w-4 text-primary" />}
      isLoading={isLoading}
      error={error}
      onHide={onHide}
      action={
        <ChartTypeSwitcher
          value={chartType}
          onChange={setChartType}
          allowedTypes={["bar", "line", "area"]}
        />
      }
    >
      <div className="h-[340px] w-full">
        {isEmpty ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            No data for this year. Add transactions or change the year.
          </div>
        ) : (
          <MonthlyTrendsChart
            chartType={chartType}
            buckets={buckets}
            formatCurrency={formatCurrency}
          />
        )}
      </div>
    </WidgetCard>
  );
}
