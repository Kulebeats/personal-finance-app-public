import React, { useMemo } from "react";
import Decimal from "decimal.js";
import type { MoneyDto } from "@shared/money";
import {
  BarChart,
  Bar,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  ReferenceLine,
} from "recharts";
import { TrendingUp } from "lucide-react";
import { WidgetCard } from "./shared/WidgetCard";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { useFormatters } from "@/contexts/SettingsContext";

// ============================================================================
// TYPES
// ============================================================================

export interface TrendingDataPoint {
  label: string;
  value: number;
  [key: string]: string | number;
}

type ReportMoney = MoneyDto & { amount: `${number}` };

export interface MonetaryTrendingDataPoint {
  label: string;
  value: number | null;
  money: ReportMoney | null;
  periodStart?: string;
}

type TrendPoint = TrendingDataPoint | MonetaryTrendingDataPoint;
type TrendReference = { value: number; label: string; money?: ReportMoney };

interface TrendingWidgetProps<Point extends TrendPoint> {
  title: string;
  description: string;
  data: Point[];
  isLoading?: boolean;
  error?: Error | null;
  color?: string | ((datum: Point) => string);
  avgColor?: string;
  icon?: React.ReactNode;
  onHide?: () => void;
  className?: string;
  onBarClick?: (datum: Point) => void;
  average?: TrendReference | null;
  formatValue?: (value: number) => string;
  formatMoneyValue?: (money: ReportMoney) => string;
}

function isMonetaryPoint(point: TrendPoint): point is MonetaryTrendingDataPoint {
  return "money" in point && typeof point.money === "object";
}

function trendReference(data: TrendPoint[]): TrendReference | null {
  if (!data.length) return null;
  if (data.every((point): point is TrendingDataPoint => !isMonetaryPoint(point))) {
    const sum = data.reduce((total, point) => total + point.value, 0);
    return { value: sum / data.length, label: "Avg" };
  }

  const amounts: ReportMoney[] = [];
  for (const point of data) {
    if (!isMonetaryPoint(point) || !point.money || point.value === null ||
        (amounts[0] && point.money.currency !== amounts[0].currency)) return null;
    amounts.push(point.money);
  }

  const count = String(amounts.length);
  const longestAmount = amounts.reduce((length, money) => Math.max(length, money.amount.length), 0);
  // Allow for the sum and enough division digits to round once at the cent.
  const Arithmetic = Decimal.clone({ precision: longestAmount + 2 * count.length + 2 });
  const mean = amounts.reduce((total, money) => total.plus(money.amount), new Arithmetic(0)).dividedBy(count);
  const value = mean.toNumber();
  if (!Number.isFinite(value)) return null;
  const amount = mean.toFixed(2, Decimal.ROUND_HALF_UP) as `${number}`;
  return { value, label: "Avg", money: { amount, currency: amounts[0].currency } };
}

// ============================================================================
// COMPONENT
// ============================================================================

export function TrendingWidget<Point extends TrendPoint>({
  title,
  description,
  data,
  isLoading,
  error,
  color = "#3b82f6",
  avgColor = "#64748b", // Default to gray for avg line
  icon = <TrendingUp className="h-4 w-4 text-primary" />,
  onHide,
  className,
  onBarClick,
  average,
  formatValue,
  formatMoneyValue,
}: TrendingWidgetProps<Point>) {
  const { formatCurrency } = useFormatters();
  const format = formatValue ?? formatCurrency;
  const formatMoney = formatMoneyValue ?? ((money: ReportMoney) => formatCurrency(money.amount, money.currency));
  const monetary = data.some(isMonetaryPoint);
  const reference = useMemo<TrendReference | null>(
    () => average !== undefined ? average : trendReference(data),
    [average, data],
  );

  const isEmpty = !isLoading && data.length === 0;

  const chartConfig: ChartConfig = {
    value: {
      label: title,
      color: typeof color === "string" ? color : "#3b82f6",
    },
  };

  const getBarColor = (datum: Point): string =>
    typeof color === "string" ? color : color(datum);

  const handleBarClick = (barData: { payload?: Point }): void => {
    if (onBarClick && barData?.payload && barData.payload.value !== null) {
      onBarClick(barData.payload);
    }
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
    >
      <div className="h-[280px] w-full">
        {isEmpty ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            No data for the selected period. Adjust filters or date range.
          </div>
        ) : (
          <ChartContainer config={chartConfig} className="w-full h-full">
            <BarChart
              data={data}
              margin={{ top: 20, right: 20, bottom: 40, left: 60 }}
            >
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
              />
              <YAxis
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                tickFormatter={(value) =>
                  `${(Number(value) / 1000).toFixed(0)}k`
                }
              />
              <ChartTooltip
                filterNull={!monetary}
                content={
                  <ChartTooltipContent
                    formatter={(coordinate, _name, item) => {
                      if (!monetary) return format(Number(coordinate));
                      const point: TrendPoint | undefined = item?.payload;
                      return point && isMonetaryPoint(point) && point.money
                        ? formatMoney(point.money)
                        : "Amount unavailable";
                    }}
                  />
                }
              />
              {reference && <ReferenceLine
                y={reference.value}
                stroke={avgColor}
                strokeWidth={2}
                strokeDasharray="4 4"
                label={{
                  value: `${reference.label}: ${reference.money
                    ? formatMoney(reference.money)
                    : format(reference.value)}`,
                  position: "insideTopRight",
                  fill: avgColor,
                  fontSize: 10,
                  fontWeight: "bold",
                }}
              />}
              <Bar
                dataKey="value"
                radius={4}
                onClick={handleBarClick}
                cursor={onBarClick ? "pointer" : undefined}
              >
                {data.map((datum, index) => (
                  <Cell key={`${datum.label}-${index}`} fill={getBarColor(datum)} />
                ))}
              </Bar>
            </BarChart>
          </ChartContainer>
        )}
      </div>
    </WidgetCard>
  );
}
