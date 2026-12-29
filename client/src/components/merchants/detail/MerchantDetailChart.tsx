/**
 * Merchant Spending Trend Chart
 */

import { useMemo } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid } from "recharts";
import { isCurrencyCode } from "@shared/denomination";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";

interface TrendPoint {
  period: string;
  total: number | string | { amount: string; currency?: string | null } | null;
}

interface MerchantDetailChartProps {
  trend: TrendPoint[];
}

const SPEND_COLOR = "#f43f5e";

const chartConfig = {
  Spend: { label: "Spend", color: SPEND_COLOR },
} satisfies ChartConfig;

function readAmount(total: unknown): number | `${number}` | null {
  const amount = total && typeof total === "object" && "amount" in total ? total.amount : total;
  if (typeof amount === "number") return Number.isFinite(amount) ? amount : null;
  if (typeof amount !== "string") return null;
  const decimal = amount.trim();
  return /^[+-]?\d+(?:\.\d+)?$/.test(decimal) ? decimal as `${number}` : null;
}

function formatTrendTotal(total: unknown): string {
  const amount = readAmount(total);
  if (amount === null) return "Amount unavailable";

  const currency = total && typeof total === "object" && "currency" in total ? total.currency : undefined;
  const formatter = isCurrencyCode(currency) && currency.length === 3
    ? new Intl.NumberFormat("en-ZM", { style: "currency", currency })
    : new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return formatter.format(amount);
}

export function MerchantDetailChart({ trend }: MerchantDetailChartProps) {
  const rows = useMemo(() => {
    if (!trend?.length) return [];
    return trend.map(({ period, total }) => {
      const amount = readAmount(total);
      const coordinate = amount === null ? null : Number(amount);
      return { x: period, Spend: Number.isFinite(coordinate) ? coordinate : null, total };
    });
  }, [trend]);

  if (!rows.length) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        No trend data for this range.
      </div>
    );
  }

  return (
    <ChartContainer config={chartConfig} className="h-full w-full">
      <LineChart
        data={rows}
        margin={{ top: 20, right: 30, bottom: 40, left: 10 }}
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
          tickFormatter={(value) => `${Number(value) / 1000}k`}
          tickLine={false}
          axisLine={false}
        />
        <ChartTooltip
          content={
            <ChartTooltipContent
              formatter={(_value, _name, point) => formatTrendTotal(point.payload?.total)}
            />
          }
        />
        <Line
          dataKey="Spend"
          stroke={SPEND_COLOR}
          strokeWidth={2}
          dot={{ r: 3, fill: SPEND_COLOR }}
          activeDot={{ r: 5 }}
        />
      </LineChart>
    </ChartContainer>
  );
}
