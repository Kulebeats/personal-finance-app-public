import { useState, useMemo } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid } from "recharts";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Loader2, TrendingUp } from "lucide-react";
import {
  useReportsForecast,
  useReportsCashflow,
  useReportsNetWorth,
  useLastNMonthsRange,
} from "@/hooks/use-reports";
import { WidgetCard } from "./shared/WidgetCard";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { useFormatters } from "@/contexts/SettingsContext";
import { calendarMonthRange } from "@/lib/calendarZone";
import { NetWorthIncompleteNotice } from "@/components/dashboard/NetWorthIncompleteNotice";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { isParsableMoneyString, type MoneyDto } from "@/lib/money";

import type { AggregationLevel } from "./AggregationFilter";

type MetricType = "net-worth" | "net-savings" | "income" | "expenses";

const chartConfig = {
  History: { label: "History", color: "hsl(var(--primary))" },
  Forecast: { label: "Forecast", color: "hsl(var(--chart-1))" },
  "Lower Bound": { label: "Lower Bound", color: "hsl(var(--muted-foreground))" },
  "Upper Bound": { label: "Upper Bound", color: "hsl(var(--muted-foreground))" },
} satisfies ChartConfig;

const BASELINE_MONTHS = 12;
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;

function finiteAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function historyAmount(value: MoneyDto | null | undefined): number | null {
  const amount = value?.amount;
  return isParsableMoneyString(amount) ? finiteAmount(Number(amount)) : null;
}

interface ForecastWidgetProps {
  className?: string;
  onHide?: () => void;
  aggregation?: AggregationLevel;
}

export function ForecastWidget({ onHide, className }: ForecastWidgetProps) {
  const [metric, setMetric] = useState<MetricType>("net-worth");
  const [projectionMonths, setProjectionMonths] = useState(6);
  const { formatCurrency } = useFormatters();

  // Also redraws both ranges when the household zone arrives.
  const historyRange = useLastNMonthsRange(BASELINE_MONTHS);
  // Income and spending show the full months the forecast is built on; the current month is forecast.
  const fullMonths = { from: calendarMonthRange(-BASELINE_MONTHS).from, to: calendarMonthRange(-1).to };
  const forecast = useReportsForecast({ metric, projectionMonths, baselineMonths: BASELINE_MONTHS });
  const netWorth = useReportsNetWorth(
    { ...historyRange, interval: "month" },
    { enabled: metric === "net-worth" },
  );
  const cashflow = useReportsCashflow(
    { ...fullMonths, interval: "month" },
    { enabled: metric !== "net-worth" },
  );

  const history = metric === "net-worth" ? netWorth : cashflow;
  const activeQueries = [forecast, history];
  const isLoading = activeQueries.some((query) => query.fetchStatus !== "idle" || query.isPending);
  const hasError = activeQueries.some((query) => query.fetchStatus === "idle" && query.isError);

  const forecastData = forecast.data;
  const netWorthData = netWorth.data;
  const cashflowData = cashflow.data;
  const chartRows = useMemo(() => {
    if (isLoading || hasError) return [];

    const historyPoints = metric === "net-worth"
      ? (netWorthData?.series?.[0]?.data ?? []).map((point) => ({
          x: point.x.slice(0, 7),
          y: historyAmount(point.y),
        }))
      : (cashflowData?.series ?? []).map((point) => ({
          x: point.periodStart.slice(0, 7),
          y: historyAmount(point[metric === "net-savings" ? "savings" : metric]),
        }));
    // Net worth is recorded daily; the last reading of a month stands for it.
    const historyByMonth = new Map(historyPoints.map((point) => [point.x, point.y]));
    // The two reports load separately, so a projection fetched while everything had a value can outlive it.
    const isPartialValue = metric === "net-worth" && netWorthData?.incomplete === true;
    const projection = isPartialValue ? [] : forecastData?.projection ?? [];
    const months = [
      ...historyPoints.map((point) => point.x),
      ...projection.map((point) => point.month),
    ].filter((month) => monthPattern.test(month)).sort();
    const firstMonth = months[0];
    const lastMonth = months.at(-1);
    if (!firstMonth || !lastMonth) return [];

    // Include empty months so lines break across missing samples.
    const rows = [];
    const last = Date.parse(lastMonth + "-01T00:00:00Z");
    for (
      const date = new Date(firstMonth + "-01T00:00:00Z");
      date.getTime() <= last;
      date.setUTCMonth(date.getUTCMonth() + 1)
    ) {
      const x = date.toISOString().slice(0, 7);
      const point = projection.find((item) => item.month === x);
      rows.push({
        x,
        History: historyByMonth.get(x) ?? null,
        Forecast: finiteAmount(point?.predicted),
        "Lower Bound": finiteAmount(point?.lowerBound),
        "Upper Bound": finiteAmount(point?.upperBound),
      });
    }
    return rows;
  }, [isLoading, hasError, metric, forecastData, netWorthData, cashflowData]);
  const hasPoints = chartRows.some((row) =>
    row.History !== null || row.Forecast !== null ||
    row["Lower Bound"] !== null || row["Upper Bound"] !== null
  );

  // Determine labels
  const getMetricLabel = (m: MetricType) => {
    switch (m) {
      case "net-worth":
        return "Net Worth";
      case "net-savings":
        return "Net Savings";
      case "income":
        return "Income";
      case "expenses":
        return "Expenses";
    }
  };

  return (
    <WidgetCard
      title="Forecast"
      description={`Projected ${getMetricLabel(
        metric
      )} (Next ${projectionMonths} Months)`}
      icon={<TrendingUp className="h-5 w-5" />}
      onHide={onHide}
      className={className}
      action={
        <div className="flex items-center gap-2">
          <Select
            value={metric}
            onValueChange={(v) => setMetric(v as MetricType)}
          >
            <SelectTrigger aria-label="Forecast metric" className="h-8 w-[120px]">
              <SelectValue placeholder="Metric" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="net-worth">Net Worth</SelectItem>
              <SelectItem value="net-savings">Net Savings</SelectItem>
              <SelectItem value="income">Income</SelectItem>
              <SelectItem value="expenses">Expenses</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={String(projectionMonths)}
            onValueChange={(v) => setProjectionMonths(Number(v))}
          >
            <SelectTrigger aria-label="Forecast length" className="h-8 w-[80px]">
              <SelectValue placeholder="Range" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="3">3m</SelectItem>
              <SelectItem value="6">6m</SelectItem>
              <SelectItem value="12">12m</SelectItem>
            </SelectContent>
          </Select>
        </div>
      }
    >
      {hasError ? (
        <WidgetErrorState
          title="Unable to load forecast"
          message="The chart needs both the forecast and its history."
          onRetry={() => {
            void Promise.all([forecast.refetch(), history.refetch()]);
          }}
        />
      ) : isLoading ? (
        <div
          role="status"
          aria-label="Loading forecast"
          className="h-[300px] flex items-center justify-center"
        >
          <Loader2 aria-hidden="true" className="w-8 h-8 animate-spin text-muted-foreground" />
        </div>
      ) : !hasPoints ? (
        <div className="h-[300px] flex items-center justify-center text-sm text-muted-foreground">
          No forecast data available
        </div>
      ) : (
        <>
        {metric === "net-worth" && (
          <NetWorthIncompleteNotice
            incomplete={netWorthData?.incomplete}
            omittedValuations={netWorthData?.omittedValuations}
          />
        )}
        <ChartContainer
          config={chartConfig}
          className="w-full"
          style={{ height: 300 }}
        >
          <LineChart
            data={chartRows}
            margin={{ top: 20, right: 20, bottom: 20, left: 10 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="x"
              tickLine={false}
              axisLine={false}
              angle={-45}
              textAnchor="end"
              height={50}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickFormatter={(value) =>
                new Intl.NumberFormat("en-US", {
                  notation: "compact",
                  compactDisplay: "short",
                }).format(Number(value))
              }
            />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  formatter={(value) => formatCurrency(Number(value))}
                />
              }
            />
            <ChartLegend content={<ChartLegendContent />} />
            {Object.entries(chartConfig).map(([id, { color }]) => (
              <Line
                key={id}
                dataKey={id}
                stroke={color}
                strokeWidth={2}
                connectNulls={false}
                dot={{ r: 3 }}
                activeDot={{ r: 5 }}
              />
            ))}
          </LineChart>
        </ChartContainer>
        </>
      )}
    </WidgetCard>
  );
}
