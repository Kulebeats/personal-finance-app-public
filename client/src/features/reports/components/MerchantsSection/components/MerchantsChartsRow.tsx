// MerchantsSection: top-merchants bar chart and merchant-category pie.
import { BarChart, Bar, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid } from "recharts";
import type { MoneyValue } from "@shared/money";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { PRIMARY_CHART_COLOR } from "../../../utils/chartTheme";
import { formatCurrency, formatAxisValue } from "../../../utils/reportFormatters";
import type { MerchantPanelRead } from "../../merchants.types";

interface MerchantsChartsRowProps {
  barData: Array<{ merchant: string; spend: number; amount: MoneyValue }>;
  barChartConfig: ChartConfig;
  pieData: Array<{ id: string; label: string; value: number; color: string; amount: MoneyValue }>;
  pieChartConfig: ChartConfig;
  isCategoryLoading: boolean;
  categoryRead?: MerchantPanelRead;
}

function formatHoverAmount(amount: MoneyValue | null | undefined): string {
  return amount == null ? "Amount unavailable" : formatCurrency(amount, null);
}

export function MerchantsChartsRow({
  barData,
  barChartConfig,
  pieData,
  pieChartConfig,
  isCategoryLoading,
  categoryRead,
}: MerchantsChartsRowProps) {
  const categoryStatus = categoryRead?.status ?? (isCategoryLoading ? "loading" : "ready");
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      {/* Bar Chart */}
      <div className="lg:col-span-2 h-[280px]">
        <ChartContainer
          config={barChartConfig}
          className="w-full h-full"
        >
          <BarChart
            data={barData}
            margin={{ top: 10, right: 20, bottom: 60, left: 60 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="merchant"
              allowDuplicatedCategory
              tickLine={false}
              axisLine={false}
              angle={-35}
              textAnchor="end"
              height={60}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickFormatter={(value) => formatAxisValue(Number(value))}
            />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  formatter={(_value, _name, point) => formatHoverAmount(point.payload?.amount)}
                />
              }
            />
            <Bar dataKey="spend" fill={PRIMARY_CHART_COLOR} radius={4} />
          </BarChart>
        </ChartContainer>
      </div>

      {/* Category Pie */}
      <div className="rounded-lg border p-3 flex flex-col">
        <p className="text-xs font-semibold uppercase text-muted-foreground">
          Spend by merchant category
        </p>
        <div className="flex-1 min-h-[220px]">
          {categoryStatus === "error" ? (
            <WidgetErrorState
              title="Unable to load merchant categories"
              message="Merchant categories could not be loaded for this range."
              onRetry={categoryRead?.retry}
              className="border-none shadow-none"
            />
          ) : categoryStatus === "loading" || categoryStatus === "paused" ? (
            <div role="status" className="flex items-center justify-center h-full text-sm text-muted-foreground">
              {categoryStatus === "paused"
                ? "Waiting for a connection to load merchant categories."
                : "Loading merchant categories…"}
            </div>
          ) : pieData.length > 0 ? (
            <ChartContainer
              config={pieChartConfig}
              className="mx-auto w-full h-full"
            >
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
                      formatter={(_value, _name, point) => formatHoverAmount(point.payload?.amount)}
                    />
                  }
                />
              </PieChart>
            </ChartContainer>
          ) : (
            <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
              No category data.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
