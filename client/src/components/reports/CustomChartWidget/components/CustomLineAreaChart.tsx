// CustomChartWidget: line and area rendering.
import { LineChart, Line, AreaChart, Area, XAxis, YAxis, CartesianGrid, ReferenceLine } from "recharts";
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

export function CustomLineAreaChart({ chartData, activeChartType, primaryMetric, secondaryMetric, formatValue, tooltipFormatter, referenceValue }: Props) {
  const series = [{ key: "primary", label: primaryMetric, color: CHART_COLORS[0] }];
  if (secondaryMetric) {
    series.push({ key: "secondary", label: secondaryMetric, color: CHART_COLORS[1] });
  }

  const lineConfig: ChartConfig = Object.fromEntries(
    series.map(({ key, label, color }) => [key, { label, color }]),
  );
  const tooltip = (
    <ChartTooltip
      content={
        <ChartTooltipContent
          labelFormatter={(_label, payload) => payload[0]?.payload?.label}
          formatter={tooltipFormatter ?? ((value, _name, item) => {
            const metric = series.find(({ key }) => key === item.dataKey)?.label;
            return metric && typeof value === "number" && Number.isFinite(value)
              ? `${metric}: ${formatValue(value)}`
              : null;
          })}
        />
      }
    />
  );

  const isArea = activeChartType === "area";
  const referenceLine = referenceValue === undefined ? null : (
    <ReferenceLine y={referenceValue} ifOverflow="extendDomain" stroke="currentColor" strokeDasharray="6 4" />
  );

  return (
    <ChartContainer config={lineConfig} className="w-full h-full">
      {isArea ? (
        <AreaChart
          data={chartData}
          margin={{ top: 10, right: 20, bottom: 40, left: 60 }}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            allowDuplicatedCategory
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
          {tooltip}
          {series.length > 1 && (
            <ChartLegend content={<ChartLegendContent />} />
          )}
          {series.map((s) => (
            <Area
              key={s.key}
              dataKey={s.key}
              stroke={s.color}
              fill={s.color}
              fillOpacity={0.1}
              strokeWidth={2}
              dot={false}
            />
          ))}
          {referenceLine}
        </AreaChart>
      ) : (
        <LineChart
          data={chartData}
          margin={{ top: 10, right: 20, bottom: 40, left: 60 }}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            allowDuplicatedCategory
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
          {tooltip}
          {series.length > 1 && (
            <ChartLegend content={<ChartLegendContent />} />
          )}
          {series.map((s) => (
            <Line
              key={s.key}
              dataKey={s.key}
              stroke={s.color}
              strokeWidth={2}
              dot={{ r: 4 }}
            />
          ))}
          {referenceLine}
        </LineChart>
      )}
    </ChartContainer>
  );
}
