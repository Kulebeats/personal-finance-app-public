// MerchantsSection: monthly spend trend for the selected merchant.
import { LineChart, Line, XAxis, YAxis, CartesianGrid } from "recharts";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { PRIMARY_CHART_COLOR } from "../../../utils/chartTheme";
import { formatCurrency, formatAxisValue } from "../../../utils/reportFormatters";
import type { MoneyDto } from "@shared/money";
import type { MerchantPanelRead, MerchantTrendSeries } from "../../merchants.types";

interface MerchantTrendChartProps {
  trendData: MerchantTrendSeries;
  selectedMerchantId: string | null;
  selectedMerchantLabel: string | null;
  noMerchantSelected?: boolean;
  isTrendLoading: boolean;
  trendRead?: MerchantPanelRead;
  currency: string | null;
}

export function MerchantTrendChart({
  trendData,
  selectedMerchantId,
  selectedMerchantLabel,
  noMerchantSelected,
  isTrendLoading,
  trendRead,
  currency,
}: MerchantTrendChartProps) {
  const trendStatus = trendRead?.status ?? (isTrendLoading ? "loading" : "ready");
  const series = trendData[0];
  const trendChartConfig: ChartConfig = {
    spend: { label: selectedMerchantLabel || series?.id || "Merchant spend", color: PRIMARY_CHART_COLOR },
  };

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
        {noMerchantSelected ? (
          <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
            A trend is unavailable for spending without a merchant.
          </div>
        ) : !selectedMerchantId ? (
          <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
            Pick a merchant to view a trend.
          </div>
        ) : trendStatus === "error" ? (
          <WidgetErrorState
            title="Unable to load merchant trend"
            message="The selected merchant’s trend could not be loaded for this range."
            onRetry={trendRead?.retry}
            className="border-none shadow-none"
          />
        ) : trendStatus === "loading" || trendStatus === "paused" ? (
          <div role="status" className="flex items-center justify-center h-full text-sm text-muted-foreground">
            {trendStatus === "paused" ? "Waiting for a connection to load the merchant trend." : "Loading merchant trend…"}
          </div>
        ) : series?.data.length ? (
          <ChartContainer
            config={trendChartConfig}
            className="w-full h-full"
          >
            <LineChart
              data={series.data.map(({ x, y, amount }) => ({ x, spend: y, amount }))}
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
                    formatter={(value, _name, point) => {
                      const amount: MoneyDto | undefined = point.payload?.amount;
                      return amount
                        ? new Intl.NumberFormat("en-ZM", { style: "currency", currency: amount.currency })
                          .format(amount.amount as `${number}`)
                        : formatCurrency(Number(value), currency);
                    }}
                  />
                }
              />
              <Line dataKey="spend" stroke={PRIMARY_CHART_COLOR} strokeWidth={2} dot={{ r: 3 }} />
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
