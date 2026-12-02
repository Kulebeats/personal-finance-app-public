// CustomChartWidget: line and area rendering.
import { LineChart, Line, AreaChart, Area, XAxis, YAxis, CartesianGrid } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type { ReportsCustomResponse } from "@shared/reports";
import type { ChartType } from "../../shared/ChartTypeSwitcher";
import { CHART_COLORS } from "./chartColors";

interface Props {
  chartData: ReportsCustomResponse["data"];
  activeChartType: ChartType;
  primaryMetric: string;
  secondaryMetric: string | undefined;
  formatValue: (value: number) => string;
}

export function CustomLineAreaChart({ chartData, activeChartType, primaryMetric, secondaryMetric, formatValue }: Props) {
  // Transform for line chart
  const series = [
    {
      id: primaryMetric,
      color: CHART_COLORS[0],
      data: chartData.map((d) => ({ x: d.label, y: d.primary })),
    },
  ];
  if (secondaryMetric) {
    series.push({
      id: secondaryMetric,
      color: CHART_COLORS[1],
      data: chartData.map((d) => ({ x: d.label, y: d.secondary || 0 })),
    });
  }

  const lineConfig = series.reduce((acc, s) => {
    acc[s.id] = { label: s.id, color: s.color };
    return acc;
  }, {} as ChartConfig);

  // Pivot series-shaped nivo data to flat rows for recharts
  const xs = Array.from(
    new Set(series.flatMap((s) => s.data.map((p) => String(p.x))))
  );
  const rows = xs.map((x) => {
    const row: Record<string, string | number> = { x };
    for (const s of series) {
      row[s.id] = s.data.find((p) => String(p.x) === x)?.y ?? 0;
    }
    return row;
  });

  const isArea = activeChartType === "area";

  return (
    <ChartContainer config={lineConfig} className="w-full h-full">
      {isArea ? (
        <AreaChart
          data={rows}
          margin={{ top: 10, right: 20, bottom: 40, left: 60 }}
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
            tickLine={false}
            axisLine={false}
            tickFormatter={(value) => formatValue(Number(value))}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent
                formatter={(value) => formatValue(Number(value))}
              />
            }
          />
          {series.length > 1 && (
            <ChartLegend content={<ChartLegendContent />} />
          )}
          {series.map((s) => (
            <Area
              key={s.id}
              dataKey={s.id}
              stroke={s.color}
              fill={s.color}
              fillOpacity={0.1}
              strokeWidth={2}
              dot={false}
            />
          ))}
        </AreaChart>
      ) : (
        <LineChart
          data={rows}
          margin={{ top: 10, right: 20, bottom: 40, left: 60 }}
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
            tickLine={false}
            axisLine={false}
            tickFormatter={(value) => formatValue(Number(value))}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent
                formatter={(value) => formatValue(Number(value))}
              />
            }
          />
          {series.length > 1 && (
            <ChartLegend content={<ChartLegendContent />} />
          )}
          {series.map((s) => (
            <Line
              key={s.id}
              dataKey={s.id}
              stroke={s.color}
              strokeWidth={2}
              dot={{ r: 4 }}
            />
          ))}
        </LineChart>
      )}
    </ChartContainer>
  );
}
