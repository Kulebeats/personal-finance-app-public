// CustomChartWidget: pie rendering.
import { PieChart, Pie, Cell } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type { ReportsCustomResponse } from "@shared/reports";
import { CHART_COLORS } from "./chartColors";

interface Props {
  chartData: ReportsCustomResponse["data"];
  formatValue: (value: number) => string;
}

export function CustomPieChart({ chartData, formatValue }: Props) {
  const pieData = chartData.map((d, index) => ({
    id: d.label,
    label: d.label,
    value: d.primary,
    color: CHART_COLORS[index % CHART_COLORS.length],
  }));

  const pieConfig = pieData.reduce((acc, item) => {
    acc[item.id] = { label: item.label, color: item.color };
    return acc;
  }, {} as ChartConfig);

  return (
    <ChartContainer config={pieConfig} className="mx-auto w-full h-full">
      <PieChart>
        <Pie
          data={pieData}
          dataKey="value"
          nameKey="id"
          innerRadius={45}
          outerRadius={75}
          paddingAngle={2}
          strokeWidth={2}
        >
          {pieData.map((d) => (
            <Cell key={d.id} fill={d.color} />
          ))}
        </Pie>
        <ChartTooltip
          content={
            <ChartTooltipContent
              nameKey="id"
              formatter={(value) => formatValue(Number(value))}
            />
          }
        />
      </PieChart>
    </ChartContainer>
  );
}
