import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useCurrentYearRange, useReportsNetWorth } from "@/hooks/use-reports";
import { useFormatters } from "@/contexts/SettingsContext";
import { Loader2 } from "lucide-react";
import Decimal from "decimal.js";
import { isCurrencyCode } from "@shared/denomination";
import { isCanonicalImportDate } from "@shared/import-date";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { shortMonthLabel } from "@/features/reports/chartSeries";
import { WidgetErrorState } from "./WidgetErrorState";
import { LastUpdated } from "./LastUpdated";
import { NetWorthIncompleteNotice } from "./NetWorthIncompleteNotice";

type NetWorthMoney = { amount: `${number}`; currency: string };
type ChartPoint = { date: string; value: number; money: NetWorthMoney };

function isNetWorthMoney(value: unknown, currency: string): value is NetWorthMoney {
  return typeof value === "object" && value !== null &&
    "currency" in value && value.currency === currency &&
    "amount" in value && typeof value.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(value.amount);
}

function readNetWorth(data: ReportsNetWorthResponse, from: string, to: string) {
  const { range, latest, series, historyCoverage, incomplete, omittedValuations } = data;
  if (!range || range.from !== from || range.to !== to || range.interval !== "month" ||
      !isCurrencyCode(range.baseCurrency) || !Array.isArray(series)) return null;
  if (historyCoverage !== undefined && historyCoverage !== "current_only" && historyCoverage !== "snapshots") return null;
  if (incomplete !== undefined && typeof incomplete !== "boolean") return null;
  if (omittedValuations !== undefined && (!Array.isArray(omittedValuations) ||
      omittedValuations.some(kind => !["holdings", "tbills", "pensions", "bonds"].includes(kind)))) return null;

  const currency = range.baseCurrency;
  const isTodayOnly = historyCoverage === "current_only";
  // Without a snapshot the repository returns today's valuation, even for a past range.
  const validDate = (date: string) => typeof date === "string" && isCanonicalImportDate(date) &&
    (isTodayOnly || (date >= from && date <= to));
  if (!latest || !validDate(latest.date) || !isNetWorthMoney(latest.netWorth, currency)) return null;

  const history = series.filter(line => line?.id === "Net Worth");
  if (series.length && (history.length !== 1 || !Array.isArray(history[0].data))) return null;
  const points: ChartPoint[] = [];
  let lastDate = "";
  for (const point of history[0]?.data ?? []) {
    if (!point || !validDate(point.x) || point.x < lastDate || !isNetWorthMoney(point.y, currency)) return null;
    const value = Number(point.y.amount);
    if (!Number.isFinite(value)) return null;
    points.push({ date: shortMonthLabel(point.x), value, money: point.y });
    lastDate = point.x;
  }
  const end = points[points.length - 1];
  if (isTodayOnly && points.length !== 1) return null;
  if (end && (lastDate !== latest.date || !new Decimal(end.money.amount).equals(latest.netWorth.amount))) return null;

  const hasOmissions = (omittedValuations?.length ?? 0) > 0;
  return {
    latest: latest.netWorth, points, isTodayOnly,
    incomplete: incomplete === true || hasOmissions, omittedValuations,
  };
}

function formatChange(first: NetWorthMoney | undefined, latest: NetWorthMoney): string | null {
  if (!first) return null;
  const startingValue = new Decimal(first.amount);
  if (startingValue.isZero()) return null;
  const change = new Decimal(latest.amount).minus(startingValue).div(startingValue.abs()).times(100);
  if (change.isZero()) return "+0.0%";
  if (change.abs().lt("0.1")) return `${change.isNegative() ? "−" : "+"}<0.1%`;
  return `${change.isPositive() ? "+" : ""}${change.toFixed(1)}%`;
}

export default function NetWorthWidget() {
  const { formatCurrency } = useFormatters();
  const { from, to } = useCurrentYearRange();

  const { data, isLoading, error, refetch, isFetching, fetchStatus, dataUpdatedAt } = useReportsNetWorth({
    from,
    to,
    interval: "month",
  });

  const netWorth = data && !error ? readNetWorth(data, from, to) : null;
  const paused = fetchStatus === "paused";
  if (!netWorth && (isLoading || isFetching || paused)) {
    return (
      <Card className="col-span-3 shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300 flex flex-col justify-center items-center py-12">
        <div role="status" className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
          {!paused && <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />}
          {paused ? "Connect to the internet to load net worth." : "Loading net worth…"}
        </div>
      </Card>
    );
  }

  if (!netWorth) {
    return (
      <WidgetErrorState
        title="Unable to load net worth"
        message="Failed to fetch your net worth data."
        onRetry={() => refetch()}
        className="col-span-3 shadow-sm border-border/50"
      />
    );
  }

  const { latest, points, isTodayOnly, incomplete, omittedValuations } = netWorth;
  const percentChange = isTodayOnly ? null : formatChange(points[0]?.money, latest);

  return (
    <Card className="col-span-3 flex h-full min-h-0 min-w-0 flex-col overflow-hidden shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
      <CardHeader className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-2">
        <div className="flex flex-col gap-1">
          <CardTitle className="text-sm font-medium text-muted-foreground uppercase tracking-wider">
            Net Worth
          </CardTitle>
          <LastUpdated
            timestamp={dataUpdatedAt}
            onRefresh={() => refetch()}
            isRefreshing={isFetching}
          />
        </div>
        {percentChange !== null && <span
          className={`max-w-full [overflow-wrap:anywhere] text-xs font-bold px-2 py-1 rounded-full border ${
            percentChange.startsWith("+")
              ? "text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-900/30 border-emerald-100 dark:border-emerald-800"
              : "text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-900/30 border-rose-100 dark:border-rose-800"
          }`}
        >
          {percentChange}
        </span>}
      </CardHeader>
      <CardContent
        role="region"
        aria-label="Net worth details"
        tabIndex={0}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) {
            event.stopPropagation();
          }
        }}
        onPointerDown={event => {
          if (event.pointerType === "touch") event.stopPropagation();
        }}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="text-3xl font-bold mb-4 text-foreground tracking-tight [overflow-wrap:anywhere]">
          {formatCurrency(latest.amount, latest.currency)}
        </div>
        {isTodayOnly && (
          <p className="text-xs text-muted-foreground mb-2">
            No snapshot history is recorded yet: this is today's value.
          </p>
        )}
        <NetWorthIncompleteNotice
          incomplete={incomplete}
          omittedValuations={omittedValuations}
        />
        <div className="h-[200px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points}>
              <defs>
                <linearGradient id="colorValue" x1="0" y1="0" x2="0" y2="1">
                  <stop
                    offset="5%"
                    stopColor="hsl(var(--primary))"
                    stopOpacity={0.2}
                  />
                  <stop
                    offset="95%"
                    stopColor="hsl(var(--primary))"
                    stopOpacity={0}
                  />
                </linearGradient>
              </defs>
              <XAxis
                dataKey="date"
                axisLine={false}
                tickLine={false}
                tick={{ fontSize: 12, fill: "hsl(var(--muted-foreground))" }}
                dy={10}
              />
              <YAxis hide={true} />
              <Tooltip
                wrapperStyle={{ maxWidth: "100%" }}
                contentStyle={{
                  backgroundColor: "hsl(var(--popover))",
                  borderColor: "hsl(var(--border))",
                  borderRadius: "var(--radius)",
                  boxShadow: "var(--shadow-md)",
                  whiteSpace: "normal",
                  overflowWrap: "anywhere",
                }}
                itemStyle={{ color: "hsl(var(--foreground))" }}
                formatter={(_value, _name, item) => {
                  const money: unknown = item.payload?.money;
                  return isNetWorthMoney(money, latest.currency)
                    ? [formatCurrency(money.amount, money.currency), "Net Worth"]
                    : null;
                }}
              />
              <Area
                type="monotone"
                dataKey="value"
                stroke="hsl(var(--primary))"
                strokeWidth={2}
                fillOpacity={1}
                fill="url(#colorValue)"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}
