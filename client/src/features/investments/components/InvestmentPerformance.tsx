import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { cn } from "@/lib/utils";
import { useDisplaySettings } from "@/hooks/use-settings";
import { formatCurrency as formatCurrencyValue } from "@/lib/format";
import { toMoneyNumber } from "@/lib/money";
import type { PerformanceDataPoint } from "@shared/investment-performance";
import type { PerformanceState, Timeframe } from "../hooks/useInvestmentsData";

interface InvestmentPerformanceProps {
  data: PerformanceDataPoint[];
  timeframe: Timeframe;
  onTimeframeChange: (timeframe: Timeframe) => void;
  state?: PerformanceState;
  isFetching?: boolean;
  onRetry?: () => void;
  // Legacy callers can supply overview props. History uses its own DTOs.
  displayCurrency?: string;
  formatCurrency?: (amount: number, currency: string) => string;
  totalGainLossPercent?: number | null;
}

export function InvestmentPerformance({
  data,
  timeframe,
  onTimeframeChange,
  state = "ready",
  isFetching,
  onRetry,
}: InvestmentPerformanceProps) {
  return (
    <Card className="p-6 shadow-sm border-border">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg font-semibold">Portfolio Performance</h3>
        <div role="group" aria-label="History period" className="flex flex-wrap gap-2">
          {(["1M", "3M", "YTD", "1Y", "ALL"] as const).map((tf) => (
            <button
              key={tf}
              type="button"
              aria-pressed={timeframe === tf}
              onClick={() => onTimeframeChange(tf)}
              className={cn(
                "px-3 py-1 text-xs font-medium rounded-full transition-colors",
                timeframe === tf
                  ? "bg-primary/10 text-primary"
                  : "hover:bg-muted text-muted-foreground"
              )}
            >
              {tf}
            </button>
          ))}
        </div>
      </div>

      <h4 className="mb-2 text-sm font-medium">Portfolio balance history</h4>
      {state === "loading" && <p role="status" className="text-muted-foreground">Loading portfolio history…</p>}
      {state === "unavailable" && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p>Couldn’t load portfolio history.</p>
          {onRetry && <Button type="button" size="sm" variant="outline" onClick={onRetry} disabled={isFetching}>
            Retry
          </Button>}
        </div>
      )}
      {state === "ready" && (data.length > 0 ? <BalanceHistoryChart data={data} />
        : <p className="text-muted-foreground">No portfolio history for this period.</p>)}
    </Card>
  );
}

function BalanceHistoryChart({ data }: { data: PerformanceDataPoint[] }) {
  const { data: displaySettings } = useDisplaySettings();
  const chartData = data.map(({ date, value }) => ({ date, value, plotValue: toMoneyNumber(value) }));
  const reportingCurrency = data[0]?.value.currency;
  const formatValue = ({ amount, currency }: PerformanceDataPoint["value"]) =>
    formatCurrencyValue(amount as `${number}`, currency, displaySettings?.numberFormat);

  return (
    <>
      {data.length === 1 && <p className="text-sm">{`${formatValue(data[0].value)} on ${data[0].date}`}</p>}
      <div className="h-[400px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={chartData} accessibilityLayer>
            <defs>
              <linearGradient id="colorPerf" x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="5%"
                  stopColor="hsl(var(--primary))"
                  stopOpacity={0.1}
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
              tick={{
                fontSize: 12,
                fill: "hsl(var(--muted-foreground))",
              }}
              dy={10}
            />
            <YAxis
              hide={false}
              axisLine={false}
              tickLine={false}
              tick={{
                fontSize: 12,
                fill: "hsl(var(--muted-foreground))",
              }}
              tickFormatter={(val) => `${reportingCurrency ?? ""} ${val / 1000}k`.trim()}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: "hsl(var(--popover))",
                borderRadius: "8px",
                border: "1px solid hsl(var(--border))",
              }}
              itemStyle={{ color: "hsl(var(--foreground))" }}
              formatter={(_value, _name, item) => {
                const point = item.payload as PerformanceDataPoint | undefined;
                return [point ? formatValue(point.value) : "Unavailable", "Portfolio balance"];
              }}
            />
            <Area
              type="monotone"
              dataKey="plotValue"
              stroke="hsl(var(--primary))"
              strokeWidth={2}
              dot={data.length === 1}
              fillOpacity={1}
              fill="url(#colorPerf)"
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}
