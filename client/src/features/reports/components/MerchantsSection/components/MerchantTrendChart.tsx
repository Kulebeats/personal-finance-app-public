// MerchantsSection: monthly spend trend for the selected merchant.
import { LineChart, Line, XAxis, YAxis, CartesianGrid } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { PRIMARY_CHART_COLOR } from "../../../utils/chartTheme";
import { formatCurrency, formatAxisValue } from "../../../utils/reportFormatters";
import type { MerchantTrendSeries } from "../../merchants.types";

interface MerchantTrendChartProps {
  trendData: MerchantTrendSeries;
  trendRows: Array<Record<string, string | number>>;
  trendChartConfig: ChartConfig;
  selectedMerchantId: string | null;
  selectedMerchantLabel: string | null;
  isTrendLoading: boolean;
  currency: string | null;
}

export function MerchantTrendChart({
  trendData,
  trendRows,
  trendChartConfig,
  selectedMerchantId,
  selectedMerchantLabel,
  isTrendLoading,
  currency,
}: MerchantTrendChartProps) {
  return (
    <div className="rounded-lg border p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <p className="text-xs font-semibold uppercase text-muted-foreground">
            Merchant spend trend
          </p>
          <p className="text-xs text-muted-foreground">
            {selectedMerchantLabel || "Select a merchant"}
          </p>
        </div>
        <span className="text-xs text-muted-foreground">Monthly</span>
      </div>
      <div className="h-[240px]">
        {!selectedMerchantId ? (
          <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
            Pick a merchant to view a trend.
          </div>
        ) : isTrendLoading ? (
          <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
            Loading...
          </div>
        ) : trendData.length > 0 ? (
          <ChartContainer
            config={trendChartConfig}
            className="w-full h-full"
          >
            <LineChart
              data={trendRows}
              margin={{ top: 20, right: 20, bottom: 50, left: 50 }}
            >
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="x"
                tickLine={false}
                axisLine={false}
                angle={-30}
                textAnchor="end"
                height={50}
              />
              <YAxis
                tickLine={false}
                axisLine={false}
                tickFormatter={(value) => formatAxisValue(Number(value))}
              />
              <ChartTooltip
                content={
                  <ChartTooltipContent
                    formatter={(value) => formatCurrency(Number(value), currency)}
                  />
                }
              />
              {trendData.map((series) => (
                <Line
                  key={series.id}
                  dataKey={series.id}
                  stroke={PRIMARY_CHART_COLOR}
                  strokeWidth={2}
                  dot={{ r: 3 }}
                />
              ))}
            </LineChart>
          </ChartContainer>
        ) : (
          <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
            No trend data for this range.
          </div>
        )}
      </div>
    </div>
  );
}
