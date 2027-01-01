import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";
import { Loader2 } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import {
  useReportsSpendingTrend,
  useCurrentMonthRange,
  useLastNMonthsRange,
  useCurrentYearRange,
} from "@/hooks/use-reports";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useState } from "react";
import { WidgetErrorState } from "./WidgetErrorState";
import { SpendingTrendLegend } from "./DashboardSpendingWidget/components/SpendingTrendLegend";
import { readSpendingTrend, type TrendPoint } from "./DashboardSpendingWidget/spendingTrend";

export default function DashboardSpendingWidget() {
  const { formatCurrency } = useFormatters();
  const { from: monthFrom, to: monthTo } = useCurrentMonthRange();
  const { from: last3From, to: last3To } = useLastNMonthsRange(3);
  const { from: yearFrom, to: yearTo, year } = useCurrentYearRange();
  const [rangeKey, setRangeKey] = useState<"month" | "last3" | "year">("month");
  const [compareKey, setCompareKey] = useState<"previous" | "none">(
    "previous"
  );

  const rangeOptions = {
    month: {
      label: "This month",
      from: monthFrom,
      to: monthTo,
      interval: "day" as const,
    },
    last3: {
      label: "Last 3 months",
      from: last3From,
      to: last3To,
      interval: "week" as const,
    },
    year: {
      label: `Year ${year}`,
      from: yearFrom,
      to: yearTo,
      interval: "month" as const,
    },
  };

  const selectedRange = rangeOptions[rangeKey];
  const compare =
    compareKey === "previous" ? ("previous_period" as const) : undefined;
  const request = {
    from: selectedRange.from,
    to: selectedRange.to,
    interval: selectedRange.interval,
    compare,
  };
  const { data, isLoading, isPending, error, refetch } = useReportsSpendingTrend(request);
  const waiting = isLoading || isPending;
  const trend = waiting || error ? null : readSpendingTrend(data, request);

  return (
    <Card
      role="region"
      aria-label="Spending trend"
      tabIndex={0}
      onKeyDown={event => {
        if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) event.stopPropagation();
      }}
      onPointerDown={event => {
        if (event.pointerType === "touch") event.stopPropagation();
      }}
      className="h-full min-h-0 min-w-0 overflow-y-auto border-border/50 bg-card shadow-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <CardTitle className="text-lg font-bold text-foreground">
            Spending
          </CardTitle>
          {trend && <span className="min-w-0 text-lg font-normal text-foreground [overflow-wrap:anywhere]">
            {formatCurrency(trend.total.amount, trend.total.currency)}
          </span>}
          <span className="text-sm text-muted-foreground">
            {selectedRange.label}
          </span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Select
            value={rangeKey}
            onValueChange={(value) =>
              setRangeKey(value as keyof typeof rangeOptions)
            }
          >
            <SelectTrigger aria-label="Spending period" className="h-11 w-[140px] max-w-full text-xs sm:h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="month">This month</SelectItem>
              <SelectItem value="last3">Last 3 months</SelectItem>
              <SelectItem value="year">Year</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={compareKey}
            onValueChange={(value) =>
              setCompareKey(value as "previous" | "none")
            }
          >
            <SelectTrigger aria-label="Compare with" className="h-11 w-[150px] max-w-full text-xs sm:h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="previous">Compare: previous</SelectItem>
              <SelectItem value="none">No comparison</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="min-w-0 pb-4">
        {waiting ? (
          <div role="status" aria-label="Loading spending trend" className="flex min-h-24 items-center justify-center">
            <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : !trend ? (
          <WidgetErrorState
            title="Unable to load spending trend"
            message="We couldn't fetch this report."
            onRetry={() => { void refetch({ cancelRefetch: false }); }}
            className="border-0 shadow-none"
          />
        ) : trend.points.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No spending data for this period.
          </p>
        ) : (
          <div className="h-[180px] w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={trend.points}
                margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="colorCurrent" x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="5%"
                      stopColor="hsl(var(--chart-5))"
                      stopOpacity={0.3}
                    />
                    <stop
                      offset="95%"
                      stopColor="hsl(var(--chart-5))"
                      stopOpacity={0}
                    />
                  </linearGradient>
                  <linearGradient id="colorPrevious" x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="5%"
                      stopColor="hsl(var(--chart-neutral))"
                      stopOpacity={0.1}
                    />
                    <stop
                      offset="95%"
                      stopColor="hsl(var(--chart-neutral))"
                      stopOpacity={0}
                    />
                  </linearGradient>
                </defs>
                <CartesianGrid
                  strokeDasharray="3 3"
                  vertical={false}
                  stroke="hsl(var(--border))"
                  opacity={0.4}
                />
                <XAxis
                  dataKey="day"
                  axisLine={false}
                  tickLine={false}
                  tick={{ fill: "hsl(var(--muted-foreground))", fontSize: 12 }}
                  dy={10}
                  interval="preserveStartEnd"
                  minTickGap={30}
                />
                <YAxis
                  axisLine={false}
                  tickLine={false}
                  tick={{ fill: "hsl(var(--muted-foreground))", fontSize: 12 }}
                  domain={[(min: number) => Math.min(0, min), (max: number) => Math.max(0, max)]}
                  tickFormatter={value => formatCurrency(value, trend.currency)}
                />
                <Tooltip<number, string>
                  contentStyle={{
                    backgroundColor: "hsl(var(--popover))",
                    borderColor: "hsl(var(--border))",
                    borderRadius: "var(--radius)",
                    boxShadow: "var(--shadow-md)",
                  }}
                  itemStyle={{ color: "hsl(var(--foreground))" }}
                  formatter={(_value, _name, entry): [string, string] => {
                    const point = entry.payload as TrendPoint | undefined;
                    const previous = entry.dataKey === "previous";
                    const money = previous ? point?.amounts.previous : point?.amounts.current;
                    return [money ? formatCurrency(money.amount, money.currency) : "Unavailable",
                      previous ? "Previous period" : "Selected period"];
                  }}
                  labelFormatter={(label) => {
                    if (selectedRange.interval === "month") {
                      return label;
                    }
                    if (selectedRange.interval === "week") {
                      return `Week of ${label}`;
                    }
                    return `Day ${label}`;
                  }}
                />
                {(trend.comparison === "available" || trend.comparison === "partial") && (
                  <Area
                    type="monotone"
                    dataKey="previous"
                    connectNulls={false}
                    dot={trend.comparison === "partial" || trend.points.length === 1}
                    stroke="hsl(var(--chart-neutral))"
                    strokeWidth={2}
                    fillOpacity={1}
                    fill="url(#colorPrevious)"
                    name="Previous period"
                  />
                )}
                <Area
                  type="monotone"
                  dataKey="current"
                  stroke="hsl(var(--chart-5))"
                  strokeWidth={3}
                  fillOpacity={1}
                  fill="url(#colorCurrent)"
                  name="Selected period"
                  dot={trend.points.length === 1}
                  activeDot={{
                    r: 6,
                    strokeWidth: 0,
                    fill: "hsl(var(--chart-5))",
                  }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        )}
        {trend && <SpendingTrendLegend comparison={trend.comparison} />}
      </CardContent>
    </Card>
  );
}
