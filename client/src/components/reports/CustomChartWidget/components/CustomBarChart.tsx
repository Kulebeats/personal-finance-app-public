// CustomChartWidget: bar and horizontal-bar rendering.
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, ReferenceLine } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type { ReportsCustomResponse } from "@shared/reports";
import type { ChartTooltipFormatter } from "../../customChartMoney";
import type { ChartType } from "../../shared/ChartTypeSwitcher";
import { CHART_COLORS } from "./chartColors";

interface Props {
  chartData: ReportsCustomResponse["data"];
  activeChartType: ChartType;
  primaryMetric: string;
  secondaryMetric: string | undefined;
  formatValue: (value: number) => string;
  tooltipFormatter?: ChartTooltipFormatter;
  referenceValue?: number;
}

export function CustomBarChart({ chartData, activeChartType, primaryMetric, secondaryMetric, formatValue, tooltipFormatter, referenceValue }: Props) {
  const keys = secondaryMetric
    ? ["primary", "secondary"]
    : ["primary"];
  const isHorizontal = activeChartType === "horizontal_bar";
  const barConfig = keys.reduce((acc, key, index) => {
    acc[key] = {
      label: key === "primary" ? primaryMetric : secondaryMetric,
      color: CHART_COLORS[index % CHART_COLORS.length],
    };
    return acc;
  }, {} as ChartConfig);

  return (
    <ChartContainer config={barConfig} className="w-full h-full">
      <BarChart
        data={chartData}
        layout={isHorizontal ? "vertical" : "horizontal"}
        margin={{
          top: 10,
          right: isHorizontal ? 20 : 10,
          bottom: 40,
          left: isHorizontal ? 60 : 10,
        }}
      >
        <CartesianGrid vertical={false} />
        {isHorizontal ? (
          <>
            <XAxis
              type="number"
              tickLine={false}
              axisLine={false}
              tickFormatter={(value) => formatValue(Number(value))}
            />
            <YAxis
              type="category"
              dataKey="label"
              tickLine={false}
              axisLine={false}
            />
          </>
        ) : (
          <>
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              angle={-45}
              textAnchor="end"
              height={50}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickFormatter={(value) => formatValue(Number(value))}
            />
          </>
        )}
        <ChartTooltip
          content={
            <ChartTooltipContent
              labelFormatter={(_label, payload) => payload[0]?.payload?.label}
              formatter={tooltipFormatter ?? (value => formatValue(Number(value)))}
            />
          }
        />
        {keys.length > 1 && <ChartLegend content={<ChartLegendContent />} />}
        {keys.map((key, index) => (
          <Bar
            key={key}
            dataKey={key}
            fill={CHART_COLORS[index % CHART_COLORS.length]}
            radius={4}
          />
        ))}
        {referenceValue !== undefined && (
          <ReferenceLine
            {...(isHorizontal ? { x: referenceValue } : { y: referenceValue })}
            ifOverflow="extendDomain"
            stroke="currentColor"
            strokeDasharray="6 4"
          />
        )}
      </BarChart>
    </ChartContainer>
  );
}
