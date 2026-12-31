/**
 * ComboChart - Combo chart component combining Bar and Line
 *
 * Used for visualizations that need primary bars with a secondary line overlay
 * (e.g., monthly values with average trend line)
 */

import React from "react";
import {
  ComposedChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  ReferenceLine,
} from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { useFormatters } from "@/contexts/SettingsContext";
import { PRIMARY_CHART_COLOR, EXPENSE_COLOR } from "@/features/reports";

export interface ComboChartData {
  label: string;
  primary: number;
  secondary?: number;
  reportRowIndex?: number;
}

interface ComboBarDatum {
  label: string;
  [key: string]: string | number;
}

interface ComboChartProps {
  data: ComboChartData[];
  primaryKey?: string;
  secondaryKey?: string;
  seriesLabels?: Record<string, string>;
  primaryColor?: string;
  secondaryColor?: string;
  height?: number;
  showAverage?: boolean;
  /** A supplied average. Null means unavailable, and omission uses the legacy local average. */
  averageValue?: number | null;
  formatValue?: (value: number) => string;
  tooltipFormatter?: React.ComponentProps<typeof ChartTooltipContent>["formatter"];
  tooltipLabelFormatter?: React.ComponentProps<typeof ChartTooltipContent>["labelFormatter"];
  onClick?: (datum: ComboChartData) => void;
}

export function ComboChart({
  data,
  primaryKey = "Primary",
  secondaryKey = "Secondary",
  seriesLabels,
  primaryColor = PRIMARY_CHART_COLOR,
  secondaryColor = EXPENSE_COLOR,
  height = 300,
  showAverage = true,
  averageValue,
  formatValue,
  tooltipFormatter,
  tooltipLabelFormatter,
  onClick,
}: ComboChartProps) {
  const { formatCurrency } = useFormatters();
  const formatAmount = formatValue ?? formatCurrency;

  const primaryAvg = showAverage && averageValue === undefined
    ? data.reduce((sum, d) => sum + d.primary, 0) / (data.length || 1)
    : averageValue;

  // Transform data into recharts-friendly flat rows (already close to source shape)
  const barData: ComboBarDatum[] = data.map((d) => ({
    label: d.label,
    [primaryKey]: d.primary,
    ...(d.secondary !== undefined ? { [secondaryKey]: d.secondary } : {}),
    ...(d.reportRowIndex !== undefined ? { reportRowIndex: d.reportRowIndex } : {}),
  }));

  // Determine if we have secondary data
  const hasSecondary = data.some((d) => d.secondary !== undefined);
  const keys = hasSecondary ? [primaryKey, secondaryKey] : [primaryKey];
  const colors = [primaryColor, secondaryColor];

  const chartConfig: ChartConfig = keys.reduce((acc, key, i) => {
    acc[key] = { label: seriesLabels?.[key] ?? key, color: colors[i % colors.length] };
    return acc;
  }, {} as ChartConfig);

  return (
    <div
      tabIndex={0}
      role="img"
      aria-label={`Combo chart showing ${seriesLabels?.[primaryKey] ?? primaryKey} and ${seriesLabels?.[secondaryKey] ?? secondaryKey}`}
      className="outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 rounded-md"
    >
      <ChartContainer
        config={chartConfig}
        className="w-full"
        style={{ height }}
      >
        <ComposedChart
          data={barData}
          margin={{ top: 20, right: 30, bottom: 50, left: 60 }}
          onClick={(state) => {
            if (!onClick) return;
            const label = state?.activeLabel;
            if (label === undefined) return;
            const datum = data.find((d) => d.label === label);
            if (datum) onClick(datum);
          }}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            angle={-45}
            textAnchor="end"
            height={50}
          />
          <YAxis
            tickFormatter={(v) => formatAmount(Number(v))}
            tickLine={false}
            axisLine={false}
          />
          <ChartTooltip content={<ChartTooltipContent formatter={tooltipFormatter} labelFormatter={tooltipLabelFormatter} />} />
          {keys.length > 1 && (
            <ChartLegend content={<ChartLegendContent />} />
          )}
          {keys.map((key, i) => (
            <Bar
              key={key}
              dataKey={key}
              fill={colors[i % colors.length]}
              radius={4}
            />
          ))}
          {showAverage && typeof primaryAvg === "number" && Number.isFinite(primaryAvg) && (
            <ReferenceLine
              y={primaryAvg}
              ifOverflow={averageValue === undefined ? "discard" : "extendDomain"}
              stroke={primaryColor}
              strokeWidth={2}
              strokeDasharray="6 4"
              strokeOpacity={0.7}
              label={averageValue === undefined ? {
                value: `Avg: ${formatAmount(primaryAvg)}`,
                position: "insideTopRight",
                fontSize: 10,
                fill: primaryColor,
              } : undefined}
            />
          )}
        </ComposedChart>
      </ChartContainer>
    </div>
  );
}

export default ComboChart;
