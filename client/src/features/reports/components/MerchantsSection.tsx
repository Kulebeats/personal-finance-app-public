/**
 * MerchantsSection Component
 *
 * Complex section displaying merchant spending with filters, charts, and tables
 */

import { Card } from "@/components/ui/card";
import { type ChartConfig } from "@/components/ui/chart";
import { Loader2 } from "lucide-react";
import { moneyValueToDecimal, toMoneyNumber, type MoneyValue } from "@/lib/money";
import { PRIMARY_CHART_COLOR } from "../utils/chartTheme";
import { formatCurrency } from "../utils/reportFormatters";
import { CHART_COLORS } from "../constants";
import { MerchantsFilters } from "./MerchantsFilters";
import { MerchantsTables } from "./MerchantsTables";
import { formatMerchantShare } from "./merchantShare";
import { MerchantsChartsRow } from "./MerchantsSection/components/MerchantsChartsRow";
import { MerchantTrendChart } from "./MerchantsSection/components/MerchantTrendChart";
import type {
  MerchantFilters,
  MerchantItem,
  MerchantTrendSeries,
} from "./merchants.types";

interface MerchantsSectionProps {
  items: MerchantItem[];
  categoryItems: MerchantItem[];
  trendData: MerchantTrendSeries;
  total: MoneyValue;
  categoryTotal: MoneyValue;
  selectedMerchantId: string | null;
  selectedMerchantLabel: string | null;
  onMerchantSelect: (id: string) => void;
  isLoading: boolean;
  isCategoryLoading: boolean;
  isTrendLoading: boolean;
  filters: MerchantFilters;
  currency: string | null; // null until known: amounts then show without a currency
}

export function MerchantsSection({
  items,
  categoryItems,
  trendData,
  total,
  categoryTotal,
  selectedMerchantId,
  selectedMerchantLabel,
  onMerchantSelect,
  isLoading,
  isCategoryLoading,
  isTrendLoading,
  filters,
  currency,
}: MerchantsSectionProps) {
  const barData = items.slice(0, 10).map((item) => ({
    merchant: item.label,
    spend: toMoneyNumber(item.value),
  }));

  const pieData = categoryItems.map((item, index) => ({
    id: item.id,
    label: item.label,
    value: toMoneyNumber(item.value),
    color: item.color || CHART_COLORS[index % CHART_COLORS.length],
  }));
  const categoryTotalValue = toMoneyNumber(categoryTotal);
  let topMerchant: { item: MerchantItem; amount: ReturnType<typeof moneyValueToDecimal> } | undefined;
  for (const item of items) {
    const amount = moneyValueToDecimal(item.value);
    if (!amount.isFinite()) continue;
    // Break equal amounts by merchant ID, as the report ranking does.
    if (!topMerchant || amount.gt(topMerchant.amount) || (amount.eq(topMerchant.amount) && item.id < topMerchant.item.id)) {
      topMerchant = { item, amount };
    }
  }
  const topShare = topMerchant ? formatMerchantShare(topMerchant.item.value, total) : "0.0";

  const barChartConfig: ChartConfig = {
    spend: { label: "Spend", color: PRIMARY_CHART_COLOR },
  };

  const pieChartConfig = pieData.reduce((acc, item) => {
    acc[item.id] = { label: item.label, color: item.color };
    return acc;
  }, {} as ChartConfig);

  const trendChartConfig = trendData.reduce((acc, series) => {
    acc[series.id] = { label: series.id, color: PRIMARY_CHART_COLOR };
    return acc;
  }, {} as ChartConfig);

  const trendXs = Array.from(
    new Set(trendData.flatMap((s) => s.data.map((p) => String(p.x)))),
  );
  const trendRows = trendXs.map((x) => {
    const row: Record<string, string | number> = { x };
    for (const s of trendData) {
      row[s.id] = s.data.find((p) => String(p.x) === x)?.y ?? 0;
    }
    return row;
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-auto space-y-6">
      {/* Filters Toolbar */}
      <MerchantsFilters filters={filters} />

      {items.length === 0 ? (
        <div className="flex items-center justify-center h-64 text-sm text-muted-foreground">
          No merchant spending for this period.
        </div>
      ) : (
        <>
          {/* Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card className="p-4">
              <p className="text-xs text-muted-foreground">Total spend</p>
              <p className="text-lg font-semibold">
                {formatCurrency(total, currency)}
              </p>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-muted-foreground">Top merchant</p>
              <p className="text-lg font-semibold">{topMerchant?.item.label || "-"}</p>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-muted-foreground">Top share</p>
              <p className="text-lg font-semibold">
                {topShare}%
              </p>
            </Card>
          </div>

          {/* Charts Row */}
          <MerchantsChartsRow
            barData={barData}
            barChartConfig={barChartConfig}
            pieData={pieData}
            pieChartConfig={pieChartConfig}
            isCategoryLoading={isCategoryLoading}
            currency={currency}
          />

          {/* Trend Chart */}
          <MerchantTrendChart
            trendData={trendData}
            trendRows={trendRows}
            trendChartConfig={trendChartConfig}
            selectedMerchantId={selectedMerchantId}
            selectedMerchantLabel={selectedMerchantLabel}
            isTrendLoading={isTrendLoading}
            currency={currency}
          />

          <MerchantsTables
            items={items}
            categoryItems={categoryItems}
            selectedMerchantId={selectedMerchantId}
            onMerchantSelect={onMerchantSelect}
            total={total}
            categoryTotalValue={categoryTotalValue}
            currency={currency}
          />
        </>
      )}
    </div>
  );
}
