import { AreaChart, Area, XAxis, YAxis, CartesianGrid } from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import { isCurrencyCode } from "@shared/denomination";
import type { ReportsAnnualResponse } from "@shared/reports";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { useReportsAnnual, useCurrentYearRange } from "@/hooks/use-reports";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { formatBreakdownMoney, readBreakdownMoney, type BreakdownMoney } from "./breakdownMoney";
import { readElapsedMonths } from "./startedAnnualMonths";

const seriesLabels = {
  Income: "Income",
  Expenses: "Expenses",
  SavingsContributions: "Net Savings",
  DebtPaid: "Debt Paid",
  NetWorth: "Net Worth",
} as const;
type SeriesId = keyof typeof seriesLabels;
type Point = { money: BreakdownMoney; value: number };
const monthStartPattern = /^\d{4}-(?:0[1-9]|1[0-2])-01$/;

const monthFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function readCumulativeChart(data: ReportsAnnualResponse | undefined, year: number) {
  const periodByLabel = new Map<string, string | null>();
  const observedPeriods = new Set<string>();
  const ambiguousPeriods = new Set<string>();
  const valuesBySeries = new Map<SeriesId, Map<string, Point | null>>();
  const currency = data?.baseCurrency;
  if (!data || !isCurrencyCode(currency) || !Array.isArray(data.monthly) || !Array.isArray(data.cumulativeSeries)) {
    return { periods: [], series: [], invalid: true };
  }
  const elapsedMonths = readElapsedMonths(data);
  if (elapsedMonths !== undefined && (typeof elapsedMonths !== "number" || !Number.isInteger(elapsedMonths)
    || elapsedMonths < 0 || elapsedMonths > 12)) {
    return { periods: [], series: [], invalid: true };
  }
  const lastStartedMonth = elapsedMonths ?? 12;
  const hasStarted = (periodStart: string) => Number(periodStart.slice(5, 7)) <= lastStartedMonth;

  let invalid = false;
  for (const month of data.monthly) {
    const periodStart = month?.periodStart;
    if (typeof periodStart !== "string" || !monthStartPattern.test(periodStart) || !periodStart.startsWith(`${year}-`)) {
      invalid = true;
      continue;
    }
    if (observedPeriods.has(periodStart)) {
      ambiguousPeriods.add(periodStart);
      invalid = true;
    }
    observedPeriods.add(periodStart);

    const label = month?.month;
    if (typeof label !== "string" || !label.trim()) {
      invalid = true;
      continue;
    }
    const ambiguous = periodByLabel.has(label);
    if (ambiguous) invalid = true;
    periodByLabel.set(label, ambiguous ? null : periodStart);
  }
  for (const [label, periodStart] of periodByLabel) {
    if (periodStart && ambiguousPeriods.has(periodStart)) periodByLabel.delete(label);
  }

  for (const series of data.cumulativeSeries) {
    const id = series?.id;
    if (typeof id !== "string" || !Object.hasOwn(seriesLabels, id)) {
      invalid = true;
      continue;
    }
    const values = new Map<string, Point | null>();
    const duplicate = valuesBySeries.has(id);
    valuesBySeries.set(id, values);
    if (duplicate || !Array.isArray(series.data)) {
      invalid = true;
      continue;
    }
    for (const point of series.data) {
      const periodStart = periodByLabel.get(point?.x);
      if (!periodStart) {
        invalid = true;
        continue;
      }
      // Future labels are still in the report, but their carried totals are not observations.
      if (!hasStarted(periodStart)) continue;
      const money = readBreakdownMoney(point?.y, currency);
      const value = Number(money?.amount);
      if (!money || !Number.isFinite(value) || values.has(periodStart)) {
        invalid = true;
        values.set(periodStart, null);
        continue;
      }
      values.set(periodStart, { money, value });
    }
  }

  const series = [...valuesBySeries].filter(([, values]) => [...values.values()].some(point => point !== null))
    .map(([id, values]) => ({ id, values, color: id === "Income" ? "#10b981" : "#f43f5e" }));
  const ordered = [...observedPeriods].filter(hasStarted).sort();
  const firstMonth = Number(ordered[0]?.slice(5, 7));
  const lastMonth = Number(ordered.at(-1)?.slice(5, 7));
  // Keep an empty bucket between known months when the response omits a calendar row.
  const periods = ordered.length === 0 ? [] : Array.from({ length: lastMonth - firstMonth + 1 }, (_, index) =>
    `${year}-${String(firstMonth + index).padStart(2, "0")}-01`,
  );
  return { periods, series, invalid };
}

export default function CumulativeGrowthWidget() {
  const { year } = useCurrentYearRange();
  const annual = useReportsAnnual({ year });
  const paused = annual.fetchStatus === "paused";
  const isWaiting = annual.fetchStatus !== "idle" || annual.isPending;
  const data = isWaiting || annual.isError ? undefined : annual.data;
  const { periods, series, invalid } = readCumulativeChart(data, year);
  const labelsByMonthStart = new Map(periods.map(periodStart => [
    periodStart, monthFormatter.format(new Date(periodStart + "T00:00:00Z")),
  ]));
  const formatMonth = (value: unknown) => labelsByMonthStart.get(String(value)) ?? String(value ?? "");
  const chartConfig: ChartConfig = Object.fromEntries(series.map(({ id, color }) => [id, { label: seriesLabels[id], color }]));
  const rows = periods.map(periodStart => ({
    x: periodStart,
    ...Object.fromEntries(series.map(({ id, values }) => [id, values.get(periodStart)?.value ?? null])),
  }));

  return (
    <Card className="shadow-sm border-border/50 bg-card h-[400px]">
      <CardHeader>
        <CardTitle className="text-base font-semibold">
          Cumulative Growth
        </CardTitle>
      </CardHeader>
      <CardContent className="h-[340px]">
        {isWaiting ? (
          <div
            role="status"
            aria-label="Loading cumulative growth"
            className="flex items-center justify-center h-full"
          >
            {paused ? (
              <p className="text-sm text-muted-foreground">Waiting for a connection to load cumulative growth.</p>
            ) : <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin text-muted-foreground" />}
          </div>
        ) : annual.isError || (series.length === 0 && invalid) ? (
          <WidgetErrorState
            title="Unable to load cumulative growth"
            onRetry={() => { void annual.refetch(); }}
            className="h-full"
          />
        ) : series.length === 0 ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            No data for this year. Add transactions or change the year.
          </div>
        ) : (
          <ChartContainer config={chartConfig} className="h-full w-full">
            <AreaChart
              data={rows}
              margin={{ top: 20, right: 30, bottom: 20, left: 10 }}
            >
              <CartesianGrid vertical={false} />
              <XAxis dataKey="x" tickFormatter={formatMonth} tickLine={false} axisLine={false} />
              <YAxis
                tickFormatter={(value) => `${(Number(value) / 1000).toFixed(0)}k`}
                tickLine={false}
                axisLine={false}
              />
              <ChartTooltip
                filterNull
                content={
                  <ChartTooltipContent
                    labelFormatter={formatMonth}
                    formatter={(_value, _name, item) => {
                      const hovered = series.find(({ id }) => id === item.dataKey);
                      const money = hovered?.values.get(item.payload?.x)?.money;
                      return hovered && money ? `${seriesLabels[hovered.id]}: ${formatBreakdownMoney(money)}` : null;
                    }}
                  />
                }
              />
              <ChartLegend content={<ChartLegendContent />} />
              {series.map(({ id, color }) => (
                <Area
                  key={id}
                  dataKey={id}
                  name={seriesLabels[id]}
                  stroke={color}
                  fill={color}
                  fillOpacity={0.1}
                  strokeWidth={2}
                  connectNulls={false}
                  dot={id === "NetWorth" ? { r: 2 } : false}
                />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}
