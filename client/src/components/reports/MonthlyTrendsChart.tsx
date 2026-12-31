import { useMemo } from "react";
import {
  BarChart,
  Bar,
  LineChart,
  Line,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";
import type { MoneyDto } from "@shared/money";
import type { ChartType } from "./shared/ChartTypeSwitcher";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { INCOME_COLOR, EXPENSE_COLOR, NET_WORTH_COLOR } from "@/features/reports";

const SERIES = {
  income: { bar: INCOME_COLOR, trend: "#10b981" },
  expenses: { bar: EXPENSE_COLOR, trend: "#f43f5e" },
  savings: { bar: NET_WORTH_COLOR, trend: "#3b82f6" },
};
type SeriesKey = keyof typeof SERIES;
const SERIES_KEYS = Object.keys(SERIES) as SeriesKey[];

type TrendBucket = { periodStart: string; label: string } & Record<SeriesKey, MoneyDto | null>;
type ChartDatum = { periodStart: string; amounts: Record<SeriesKey, MoneyDto | null> } & Record<SeriesKey, number | null>;

interface MonthlyTrendsChartProps {
  chartType: ChartType;
  buckets: TrendBucket[];
  formatCurrency: (amount: `${number}`, currency: string) => string;
}

function chartCoordinate(amount: MoneyDto | null) {
  const value = amount ? Number(amount.amount) : null;
  return value !== null && Number.isFinite(value) ? value : null;
}

function isSeriesKey(value: unknown): value is SeriesKey {
  return typeof value === "string" && Object.hasOwn(SERIES, value);
}

const formatAxisValue = (value: number) => `${(value / 1000).toFixed(0)}k`;

export function MonthlyTrendsChart({ chartType, buckets, formatCurrency }: MonthlyTrendsChartProps) {
  const chartData = useMemo(() => buckets.map(({ periodStart, income, expenses, savings }): ChartDatum => ({
    periodStart,
    amounts: { income, expenses, savings },
    income: chartCoordinate(income),
    expenses: chartCoordinate(expenses),
    savings: chartCoordinate(savings),
  })), [buckets]);
  const labels = useMemo(() => new Map(buckets.map(bucket => [bucket.periodStart, bucket.label])), [buckets]);

  const isBar = chartType === "bar" || chartType === "horizontal_bar";
  const isArea = chartType === "area";
  if (!isBar && !isArea && chartType !== "line") return null;
  const Chart = isBar ? BarChart : isArea ? AreaChart : LineChart;
  const colorMode = isBar ? "bar" : "trend";
  const config: ChartConfig = Object.fromEntries(
    SERIES_KEYS.map(key => [key, { label: key === "savings" ? "Net Savings" : key, color: SERIES[key][colorMode] }]),
  );
  const formatPeriod = (periodStart: string) => labels.get(periodStart) ?? periodStart;

  return (
    <ChartContainer config={config} className="w-full h-full">
      <Chart data={chartData} margin={{ top: 20, right: 30, bottom: 50, left: 60 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="periodStart"
          tickFormatter={formatPeriod}
          tickLine={false}
          axisLine={false}
          angle={-45}
          textAnchor="end"
          height={60}
        />
        <YAxis tickLine={false} axisLine={false} tickFormatter={formatAxisValue} />
        <ChartTooltip
          filterNull={false}
          content={
            <ChartTooltipContent
              labelFormatter={formatPeriod}
              formatter={(_coordinate, _name, item) => {
                const row: ChartDatum | undefined = item.payload;
                const amount = isSeriesKey(item.dataKey) ? row?.amounts?.[item.dataKey] : null;
                return amount ? formatCurrency(amount.amount as `${number}`, amount.currency) : "Amount unavailable";
              }}
            />
          }
        />
        <ChartLegend content={<ChartLegendContent />} />
        {SERIES_KEYS.map(key => {
          const color = SERIES[key][colorMode];
          if (isBar) return <Bar key={key} dataKey={key} fill={color} radius={4} />;
          if (isArea) {
            return (
              <Area key={key} dataKey={key} stroke={color} fill={color} fillOpacity={0.15} strokeWidth={2} dot={{ r: 3 }} />
            );
          }
          return <Line key={key} dataKey={key} stroke={color} strokeWidth={2} dot={{ r: 3 }} />;
        })}
      </Chart>
    </ChartContainer>
  );
}
