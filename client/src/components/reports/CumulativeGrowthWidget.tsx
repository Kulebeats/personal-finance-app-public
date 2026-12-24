import { AreaChart, Area, XAxis, YAxis, CartesianGrid } from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { useReportsAnnual, useCurrentYearRange } from "@/hooks/use-reports";
import { formatCurrency, toMoneyNumber } from "@/lib/money";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";

const monthFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export default function CumulativeGrowthWidget() {
  const { year } = useCurrentYearRange();
  const annual = useReportsAnnual({ year });
  const isWaiting = annual.fetchStatus !== "idle" || annual.isPending;
  const data = isWaiting || annual.isError ? undefined : annual.data;

  const months = [...(data?.monthly ?? [])].sort((a, b) => a.periodStart.localeCompare(b.periodStart));
  const monthStartsByLabel = new Map(months.map(({ month, periodStart }) => [month, periodStart]));
  const labelsByMonthStart = new Map(months.map(({ periodStart }) => [
    periodStart, monthFormatter.format(new Date(periodStart + "T00:00:00Z")),
  ]));
  const formatMonth = (value: unknown) => labelsByMonthStart.get(String(value)) ?? String(value ?? "");

  const cumulativeData = (data?.cumulativeSeries ?? []).map((series) => {
    const values = new Map<string, number>();
    for (const point of series.data) {
      const periodStart = monthStartsByLabel.get(point.x);
      if (periodStart !== undefined) values.set(periodStart, toMoneyNumber(point.y));
    }
    return { id: series.id, color: series.id === "Income" ? "#10b981" : "#f43f5e", values };
  }).filter((series) => series.values.size > 0);

  const chartConfig = cumulativeData.reduce((acc, series) => {
    acc[series.id] = { label: series.id, color: series.color };
    return acc;
  }, {} as ChartConfig);

  const rows = months.map(({ periodStart }) => ({
    x: periodStart,
    ...Object.fromEntries(cumulativeData.map(({ id, values }) => [id, values.get(periodStart) ?? null])),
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
            <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : annual.isError ? (
          <WidgetErrorState
            title="Unable to load cumulative growth"
            onRetry={() => { void annual.refetch(); }}
            className="h-full"
          />
        ) : cumulativeData.length === 0 ? (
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
                    formatter={(value) => formatCurrency(Number(value), data?.baseCurrency ?? "")}
                  />
                }
              />
              <ChartLegend content={<ChartLegendContent />} />
              {cumulativeData.map((series) => (
                <Area
                  key={series.id}
                  dataKey={series.id}
                  stroke={series.color}
                  fill={series.color}
                  fillOpacity={0.1}
                  strokeWidth={2}
                  connectNulls={false}
                  dot={series.id === "NetWorth" ? { r: 2 } : false}
                />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}
