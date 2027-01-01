import { AreaChart, Area, XAxis, YAxis, CartesianGrid } from "recharts";
import { Loader2 } from "lucide-react";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { formatCurrency } from "@/lib/format";
import { NetWorthIncompleteNotice } from "@/components/dashboard/NetWorthIncompleteNotice";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { NET_WORTH_COLOR } from "../utils/chartTheme";
import { formatAxisValue } from "../utils/reportFormatters";
import { readNetWorthReport, type NetWorthDateRange, type NetWorthMoney } from "./netWorthReportData";

type LegacySeries = Array<{ id: string; data: Array<{ x: string; y: number }> }>;
type ChartRow = { x: string } & Record<string, string | number | NetWorthMoney | null>;

type NetWorthSectionProps = { isLoading: boolean } & (
  | {
      report: ReportsNetWorthResponse | null | undefined;
      range: NetWorthDateRange;
      numberFormat?: string;
      isPaused?: boolean;
      onRetry?: () => void;
    }
  | { data: LegacySeries; currency: string | null }
);

const snapshotConfig = { value: { label: "Net Worth", color: NET_WORTH_COLOR } } satisfies ChartConfig;

function NetWorthChart({ rows, config, formatValue, markersOnly = false }: {
  rows: ChartRow[];
  config: ChartConfig;
  formatValue: (x: string, value: number) => string | null;
  markersOnly?: boolean;
}) {
  return (
    <ChartContainer config={config} className="h-[280px] w-full min-w-0">
      <AreaChart data={rows} margin={{ top: 16, right: 16, bottom: 8, left: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="x" tickLine={false} axisLine={false} minTickGap={12} interval="preserveStartEnd" />
        <YAxis width={60} domain={["auto", "auto"]} tickFormatter={(value) => formatAxisValue(Number(value))}
          tickLine={false} axisLine={false} />
        <ChartTooltip
          filterNull
          content={<ChartTooltipContent formatter={(value, _name, entry) => (
            typeof value === "number" ? formatValue(String(entry.payload?.x ?? ""), value) : null
          )} />}
        />
        {Object.keys(config).map(key => (
          <Area
            key={key}
            dataKey={key}
            name={key === "value" ? "Net Worth" : key}
            stroke={markersOnly ? "none" : NET_WORTH_COLOR}
            fill={markersOnly ? "none" : NET_WORTH_COLOR}
            fillOpacity={0.1}
            strokeWidth={2}
            connectNulls={false}
            dot={markersOnly ? { r: 4, fill: NET_WORTH_COLOR, stroke: NET_WORTH_COLOR } : false}
          />
        ))}
      </AreaChart>
    </ChartContainer>
  );
}

export function NetWorthSection(props: NetWorthSectionProps) {
  const paused = "report" in props && props.isPaused;
  if (props.isLoading || paused) {
    return (
      <div role="status" className="flex min-h-[280px] items-center justify-center gap-2 text-sm text-muted-foreground">
        {!paused && <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />}
        {paused ? "Connect to load net worth." : "Loading net worth…"}
      </div>
    );
  }

  if ("report" in props) {
    const report = readNetWorthReport(props.report, props.range);
    if (!report) return (
      <WidgetErrorState
        title="Unable to load net worth"
        message="Net worth data is unavailable for this period."
        onRetry={props.onRetry}
        className="border-none shadow-none"
      />
    );

    const { points, latest, date, currentOnly, outsideRange, incomplete, omittedValuations } = report;
    const formatMoney = (money: NetWorthMoney) => formatCurrency(money.amount, money.currency, props.numberFormat);
    const byDate = new Map(points.map(point => [point.x, point.money]));
    const label = currentOnly ? "Current valuation only" : "Latest recorded net worth";
    return (
      <section aria-label="Net worth values" className="min-w-0 space-y-3">
        <NetWorthIncompleteNotice incomplete={incomplete} omittedValuations={omittedValuations} />
        <div>
          <p className="text-sm text-muted-foreground">
            {label}{incomplete ? " (partial)" : ""} as of <time dateTime={date}>{date}</time>
          </p>
          <p className="text-2xl font-semibold tabular-nums [overflow-wrap:anywhere]">{formatMoney(latest)}</p>
        </div>
        {currentOnly ? (
          <p className="text-sm text-muted-foreground">
            No snapshots are available for this view. {outsideRange
              ? "The current valuation falls outside the selected period."
              : "Showing the current valuation."}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">Each marker is a recorded snapshot.</p>
        )}
        <NetWorthChart
          rows={points}
          config={snapshotConfig}
          formatValue={x => { const money = byDate.get(x); return money ? formatMoney(money) : null; }}
          markersOnly
        />
        {!currentOnly && <details className="text-sm">
          <summary className="cursor-pointer font-medium">View recorded values</summary>
          <table className="mt-2 w-full table-fixed text-left">
            <caption className="sr-only">{incomplete ? "Partial net worth snapshots" : "Net worth snapshots"}</caption>
            <thead><tr><th scope="col">Snapshot date</th><th scope="col">Net worth</th></tr></thead>
            <tbody>
              {points.map(({ x, money }) => <tr key={x} className="border-b border-border">
                <td className="py-1"><time dateTime={x}>{x}</time></td>
                <td className="py-1 tabular-nums [overflow-wrap:anywhere]">{formatMoney(money)}</td>
              </tr>)}
            </tbody>
          </table>
        </details>}
      </section>
    );
  }

  const { data, currency } = props;
  const xs = [...new Set(data.flatMap(series => series.data.map(point => point.x)))];
  if (!xs.length) return <p className="text-sm text-muted-foreground">No net worth data for this period.</p>;
  const config: ChartConfig = Object.fromEntries(data.map(({ id }) => [id, { label: id, color: NET_WORTH_COLOR }]));
  const rows = xs.map(x => {
    const row: ChartRow = { x };
    for (const series of data) {
      const y = series.data.find(point => point.x === x)?.y;
      row[series.id] = typeof y === "number" && Number.isFinite(y) ? y : null;
    }
    return row;
  });
  return <NetWorthChart rows={rows} config={config} formatValue={(_x, value) => currency ? formatCurrency(value, currency) : String(value)} />;
}
