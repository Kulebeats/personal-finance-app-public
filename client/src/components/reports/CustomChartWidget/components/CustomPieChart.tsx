// CustomChartWidget: pie rendering.
import { PieChart, Pie, Cell } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type { ChartTooltipFormatter, CustomChartDatum } from "../../customChartMoney";
import { CHART_COLORS } from "./chartColors";

interface Props {
  chartData: CustomChartDatum[];
  formatValue: (value: number) => string;
  tooltipFormatter?: ChartTooltipFormatter;
}

export function CustomPieChart({ chartData, formatValue, tooltipFormatter }: Props) {
  const pieData = chartData.map((d, index) => ({
    id: d.label,
    label: d.label,
    value: d.primary,
    reportRowIndex: d.reportRowIndex,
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
          {pieData.map((d, index) => (
            <Cell key={index} fill={d.color} />
          ))}
        </Pie>
        <ChartTooltip
          content={
            <ChartTooltipContent
              nameKey="id"
              labelFormatter={(_label, payload) => payload[0]?.payload?.label}
              formatter={tooltipFormatter ?? (value => formatValue(Number(value)))}
            />
          }
        />
      </PieChart>
    </ChartContainer>
  );
}
