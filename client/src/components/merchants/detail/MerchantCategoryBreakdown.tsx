/**
 * Category Breakdown Section for Merchant Detail
 */

import { formatCurrency } from "@/lib/format";
import { formatSpendingMoney } from "@/components/weekly-recap/formatSpendingMoney";
import type { MoneyValue } from "@shared/money";

interface BreakdownItem {
  id: string;
  label: string;
  value: MoneyValue | number;
  percent: number;
}

interface MerchantCategoryBreakdownProps {
  items: BreakdownItem[];
  unavailable?: boolean;
  loading?: boolean;
}

export function MerchantCategoryBreakdown({
  items,
  unavailable,
  loading,
}: MerchantCategoryBreakdownProps) {
  return (
    <div className="mt-6">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Category breakdown</h3>
      </div>
      <div className="mt-2 space-y-2">
        {!unavailable && !loading && items.length > 0 ? (
          items.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between rounded border px-3 py-2 text-sm"
            >
              <div>
                <p className="font-medium">{item.label}</p>
                <p className="text-xs text-muted-foreground">
                  {(item.percent ?? 0).toFixed(1)}%
                </p>
              </div>
              <div className="font-mono">
                {formatSpendingMoney(typeof item.value === "object" ? item.value : undefined, formatCurrency)}
              </div>
            </div>
          ))
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {unavailable ? "Category breakdown unavailable."
              : loading ? "Loading category breakdown…"
                : "No category breakdown for this range."}
          </p>
        )}
      </div>
    </div>
  );
}
