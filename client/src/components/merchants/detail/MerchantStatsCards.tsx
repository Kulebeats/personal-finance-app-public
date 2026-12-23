/**
 * Statistics Cards for Merchant Detail View
 */

import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/format";
import { type MoneyValue } from "@/lib/money";
import { formatSpendingMoney } from "@/components/weekly-recap/formatSpendingMoney";

interface AnalyticsData {
  totalSpent?: MoneyValue | number | null;
  transactionCount?: number | null;
  averageTransaction?: MoneyValue | number | null;
}

interface QuickRangeData {
  totalSpent?: MoneyValue | number | null;
}

interface MerchantStatsCardsProps {
  analytics: AnalyticsData | undefined;
  last30: QuickRangeData | undefined;
  last90: QuickRangeData | undefined;
  last365: QuickRangeData | undefined;
  onQuickRange: (days: number) => void;
}

function exactAmount(value: MoneyValue | number | null | undefined): string {
  return formatSpendingMoney(typeof value === "object" ? value : undefined, formatCurrency);
}

export function MerchantStatsCards({
  analytics,
  last30,
  last90,
  last365,
  onQuickRange,
}: MerchantStatsCardsProps) {
  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
        <div className="rounded border p-4">
          <p className="text-xs text-muted-foreground">Total spent</p>
          <p className="text-lg font-semibold">
            {exactAmount(analytics?.totalSpent)}
          </p>
          <p className="text-xs text-muted-foreground">
            Exact total. Each transaction is rounded to the cent, so rows may not add up to it exactly.
          </p>
        </div>
        <div className="rounded border p-4">
          <p className="text-xs text-muted-foreground">Transactions</p>
          <p className="text-lg font-semibold">
            {analytics?.transactionCount ?? "Unavailable"}
          </p>
        </div>
        <div className="rounded border p-4">
          <p className="text-xs text-muted-foreground">Average</p>
          <p className="text-lg font-semibold">
            {exactAmount(analytics?.averageTransaction)}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-semibold">Quick ranges</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onQuickRange(30)}
            >
              Last 30 days
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onQuickRange(90)}
            >
              Last 90 days
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onQuickRange(365)}
            >
              Last 365 days
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="rounded border p-3">
            <p className="text-xs text-muted-foreground">Last 30 days</p>
            <p className="text-base font-semibold">
              {exactAmount(last30?.totalSpent)}
            </p>
          </div>
          <div className="rounded border p-3">
            <p className="text-xs text-muted-foreground">Last 90 days</p>
            <p className="text-base font-semibold">
              {exactAmount(last90?.totalSpent)}
            </p>
          </div>
          <div className="rounded border p-3">
            <p className="text-xs text-muted-foreground">Last 365 days</p>
            <p className="text-base font-semibold">
              {exactAmount(last365?.totalSpent)}
            </p>
          </div>
        </div>
      </div>
    </>
  );
}
