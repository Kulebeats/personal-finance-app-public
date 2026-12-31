import React, { useMemo } from "react";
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
import { TrendingUp } from "lucide-react";
import { WidgetCard, type ChartType } from "./shared/WidgetCard";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type { MoneyDto } from "@shared/money";
import { useReportMoney } from "./useReportMoney";

export interface ComparisonDataPoint {
  label: string;
  /** Chart coordinates. Null keeps the period without drawing a value. */
  primary: number | null;
  secondary?: number | null;
  primaryMoney?: MoneyDto;
  secondaryMoney?: MoneyDto;
  primaryPercent?: string;
  [key: string]: string | number | MoneyDto | null | undefined;
}

interface ComparisonWidgetProps {
  title: string;
  description: string;
  data: ComparisonDataPoint[];
  primaryKey: string;
  secondaryKey?: string;
  isLoading?: boolean;
  error?: Error | null;
  primaryColor?: string;
  secondaryColor?: string;
  icon?: React.ReactNode;
  onHide?: () => void;
  className?: string;
  defaultChartType?: ChartType;
  chartMode?: {
    value: ChartType;
    onChange: (type: ChartType) => void;
  };
  /** What the coordinates measure when a point carries no money. */
  unit?: "number" | "percent";
  onBarClick?: (datum: ComparisonDataPoint) => void;
}

export function ComparisonWidget({
  title,
  description,
  data,
  primaryKey,
  secondaryKey,
  isLoading,
  error,
  primaryColor = "#10b981",
  secondaryColor = "#f43f5e",
  icon = <TrendingUp className="h-4 w-4 text-primary" />,
  onHide,
  className,
  defaultChartType = "bar",
  chartMode,
  unit = "number",
  onBarClick,
}: ComparisonWidgetProps) {
  const formatMoney = useReportMoney();
  const [localChartType, setLocalChartType] = React.useState<ChartType>(defaultChartType);
  const chartType = chartMode?.value ?? localChartType;

  const isEmpty = !isLoading && data.length === 0;
  const unavailablePeriods = data.filter(({ primary }) => primary === null).map(({ label }) => label);

  const chartConfig = useMemo<ChartConfig>(
    () => ({
      [primaryKey]: { label: primaryKey, color: primaryColor },
      ...(secondaryKey ? { [secondaryKey]: { label: secondaryKey, color: secondaryColor } } : {}),
    }),
    [primaryKey, secondaryKey, primaryColor, secondaryColor],
  );

  const chartData = useMemo(
    () =>
      data.map((d) => ({
        label: d.label,
        [primaryKey]: d.primary,
        primaryMoney: d.primaryMoney,
        primaryPercent: d.primaryPercent,
        ...(secondaryKey ? { [secondaryKey]: d.secondary ?? null, secondaryMoney: d.secondaryMoney } : {}),
      })),
    [data, primaryKey, secondaryKey],
  );

  const handleBarClick = (payload: { payload?: ComparisonDataPoint }) => {
    if (onBarClick && payload?.payload) {
      const original = data.find((d) => d.label === payload.payload?.label);
      if (original) onBarClick(original);
    }
  };

  const formatTick = (value: number) =>
    unit === "percent" ? `${value}%` : `${(value / 1000).toFixed(0)}k`;

  const tooltip = (
    <ChartTooltip
      filterNull={false}
      content={
        <ChartTooltipContent
          formatter={(value, name, item) => {
            if (value == null) return `${name}: Unavailable`;
            const isPrimary = item.dataKey === primaryKey;
            const money: MoneyDto | undefined = isPrimary ? item.payload.primaryMoney : item.payload.secondaryMoney;
            if (money) return `${name}: ${formatMoney(money)}`;
            if (unit === "percent") {
              const exact = isPrimary ? item.payload.primaryPercent : undefined;
              return `${name}: ${exact ?? Number(value).toFixed(1)}%`;
            }
            return `${name}: ${Number(value).toLocaleString()}`;
          }}
        />
      }
    />
  );

  const renderChart = () => {
    if (chartType === "bar") {
      return (
        <ChartContainer config={chartConfig} className="h-full w-full">
          <BarChart
            data={chartData}
            margin={{ top: 20, right: 30, bottom: 50, left: 60 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              angle={-45}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickFormatter={formatTick}
            />
            {tooltip}
            <ChartLegend content={<ChartLegendContent />} />
            <Bar
              dataKey={primaryKey}
              fill={primaryColor}
              radius={4}
              onClick={handleBarClick}
            />
            {secondaryKey && (
              <Bar dataKey={secondaryKey} fill={secondaryColor} radius={4} onClick={handleBarClick} />
            )}
          </BarChart>
        </ChartContainer>
      );
    }

    if (chartType === "area") {
      return (
        <ChartContainer config={chartConfig} className="h-full w-full">
          <AreaChart
            data={chartData}
            margin={{ top: 20, right: 30, bottom: 50, left: 60 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              angle={-45}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickFormatter={formatTick}
            />
            {tooltip}
            <ChartLegend content={<ChartLegendContent />} />
            <Area
              dataKey={primaryKey}
              stroke={primaryColor}
              fill={primaryColor}
              fillOpacity={0.15}
              strokeWidth={2}
              dot={{ r: 4 }}
              connectNulls={false}
            />
            {secondaryKey && (
              <Area
                dataKey={secondaryKey}
                stroke={secondaryColor}
                fill={secondaryColor}
                fillOpacity={0.15}
                strokeWidth={2}
                dot={{ r: 4 }}
                connectNulls={false}
              />
            )}
          </AreaChart>
        </ChartContainer>
      );
    }

    return (
      <ChartContainer config={chartConfig} className="h-full w-full">
        <LineChart
          data={chartData}
          margin={{ top: 20, right: 30, bottom: 50, left: 60 }}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            angle={-45}
            textAnchor="end"
            height={60}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            tickFormatter={formatTick}
          />
          {tooltip}
          <ChartLegend content={<ChartLegendContent />} />
          <Line
            dataKey={primaryKey}
            stroke={primaryColor}
            strokeWidth={2}
            dot={{ r: 4 }}
            connectNulls={false}
          />
          {secondaryKey && (
            <Line dataKey={secondaryKey} stroke={secondaryColor} strokeWidth={2} dot={{ r: 4 }} connectNulls={false} />
          )}
        </LineChart>
      </ChartContainer>
    );
  };

  return (
    <WidgetCard
      title={title}
      description={description}
      icon={icon}
      isLoading={isLoading}
      error={error}
      onHide={onHide}
      className={className}
      chartType={chartType}
      availableChartTypes={["bar", "line", "area"]}
      onChartTypeChange={chartMode?.onChange ?? setLocalChartType}
    >
      <div className="h-[280px] w-full">
        {isEmpty ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            No data for the selected period. Adjust filters or date range.
          </div>
        ) : (
          renderChart()
        )}
      </div>
      {unavailablePeriods.length > 0 && (
        <p className="text-sm text-muted-foreground">Unavailable periods: {unavailablePeriods.join(", ")}.</p>
      )}
    </WidgetCard>
  );
}
