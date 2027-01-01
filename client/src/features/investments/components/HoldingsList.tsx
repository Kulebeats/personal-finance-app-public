import { useState, useMemo } from "react";
import { Card } from "@/components/ui/card";
import { SortableTableHeader } from "@/components/ui/SortableTableHeader";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import { differenceInDays } from "date-fns";
import { RecordInvestmentTransactionModal } from "./RecordInvestmentTransactionModal";
import type { Holding } from "@/hooks/useInvestments";
import { UNIT_PRICE_DIGITS } from "@/lib/format";
import { parseMoneyString } from "@/lib/money";
import { holdingPrice, holdingReturnPercent, isValuationMoney, type InvestmentCurrencyFormatter } from "../holding-valuation";
import { isZeroQuantityHolding, useHoldingRemoval } from "./DeleteHoldingDialog";
import { HouseholdPriceAction } from "./HouseholdSecurityPriceDialog";

interface HoldingsListProps {
  holdings: Holding[];
  displayCurrency?: string;
  formatCurrency: InvestmentCurrencyFormatter;
}

/** Decimal places a stored share count can have. */
const QUANTITY_DIGITS = 8;

type SortField = "name" | "value" | "quantity" | "change" | "price";
type SortDirection = "asc" | "desc";

export function HoldingsList({
  holdings,
  formatCurrency,
}: HoldingsListProps) {
  const [sortField, setSortField] = useState<SortField>("value");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const removal = useHoldingRemoval();

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === "asc" ? "desc" : "asc");
    } else {
      setSortField(field);
      setSortDirection("desc"); // Default to desc for new fields typically
    }
  };

  const sortedHoldings = useMemo(() => {
    return holdings.map(holding => ({
      holding,
      price: holdingPrice(holding),
      value: isValuationMoney(holding.currentValue) ? holding.currentValue : null,
      returnPercent: holdingReturnPercent(holding),
    })).sort((a, b) => {
      let comparison = 0;

      switch (sortField) {
        case "name":
          const nameA = a.holding.security?.symbol || "";
          const nameB = b.holding.security?.symbol || "";
          comparison = nameA.localeCompare(nameB);
          break;
        case "value":
          if (!a.value) return b.value ? 1 : 0;
          if (!b.value) return -1;
          comparison = parseMoneyString(a.value.amount).comparedTo(parseMoneyString(b.value.amount));
          break;
        case "quantity":
          comparison = parseMoneyString(a.holding.quantity).comparedTo(parseMoneyString(b.holding.quantity));
          break;
        case "price":
          if (!a.price) return b.price ? 1 : 0;
          if (!b.price) return -1;
          comparison = parseMoneyString(a.price.amount).comparedTo(parseMoneyString(b.price.amount));
          break;
        case "change":
          if (a.returnPercent === null) return b.returnPercent === null ? 0 : 1;
          if (b.returnPercent === null) return -1;
          comparison = a.returnPercent - b.returnPercent;
          break;
      }

      return sortDirection === "asc" ? comparison : -comparison;
    });
  }, [holdings, sortField, sortDirection]);

  return (
    <Card className="lg:col-span-3 shadow-sm border-border overflow-hidden">
      <table aria-label="Holdings" className="w-full text-sm text-left">
        <thead className="bg-muted/30 text-muted-foreground font-medium border-b border-border">
          <tr>
            <SortableTableHeader
              sortKey="name"
              currentSort={sortField}
              sortDirection={sortDirection}
              onSort={(key) => handleSort(key as SortField)}
              className="text-left"
            >
              Name
            </SortableTableHeader>
            <th className="px-6 py-3">Sector</th>
            <SortableTableHeader
              sortKey="price"
              currentSort={sortField}
              sortDirection={sortDirection}
              onSort={(key) => handleSort(key as SortField)}
              className="text-right"
            >
              Price
            </SortableTableHeader>
            <SortableTableHeader
              sortKey="quantity"
              currentSort={sortField}
              sortDirection={sortDirection}
              onSort={(key) => handleSort(key as SortField)}
              className="text-right"
            >
              Quantity
            </SortableTableHeader>
            <SortableTableHeader
              sortKey="value"
              currentSort={sortField}
              sortDirection={sortDirection}
              onSort={(key) => handleSort(key as SortField)}
              className="text-right"
            >
              Value
            </SortableTableHeader>
            <SortableTableHeader
              sortKey="change"
              currentSort={sortField}
              sortDirection={sortDirection}
              onSort={(key) => handleSort(key as SortField)}
              className="text-right"
            >
              Gain/Loss
            </SortableTableHeader>
            <th className="px-6 py-3"></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {sortedHoldings.map(({ holding: h, price, value, returnPercent }) => (
            <tr
              key={h.id}
              className="hover:bg-muted/20 group cursor-pointer transition-colors"
            >
              <td className="px-6 py-4">
                <div className="font-bold text-foreground">
                  {h.security?.symbol ?? "N/A"}
                </div>
                <div className="text-muted-foreground text-xs">
                  {h.security?.name ?? "Unknown Security"}
                </div>
              </td>
              <td className="px-6 py-4 text-muted-foreground">
                {h.security?.sector ?? h.security?.type ?? "-"}
              </td>
              <td className="px-6 py-4 text-right tabular-nums">
                <div className="flex items-center justify-end gap-2">
                  {!h.security?.valuationPrice && h.security?.lastPriceUpdate &&
                    differenceInDays(
                      new Date(),
                      new Date(h.security.lastPriceUpdate),
                    ) > 7 && (
                      <div
                        title={`Price stale. Last updated: ${new Date(
                          h.security.lastPriceUpdate,
                        ).toLocaleDateString()}`}
                      >
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-500 dark:text-amber-400" />
                      </div>
                    )}
                  {price ? formatCurrency(price.amount, price.currency, UNIT_PRICE_DIGITS)
                    : <span className="text-muted-foreground text-xs">No price</span>}
                </div>
                {h.security?.valuationPrice && (
                  <div className="text-xs text-muted-foreground">
                    Household price, valid through {h.security.valuationPrice.validThrough}
                  </div>
                )}
              </td>
              <td className="px-6 py-4 text-right tabular-nums">
                {new Intl.NumberFormat(undefined, { maximumFractionDigits: QUANTITY_DIGITS }).format(h.quantity as `${number}`)}
              </td>
              <td className="px-6 py-4 text-right font-medium tabular-nums">
                {value ? formatCurrency(value.amount, value.currency)
                  : <span className="text-muted-foreground text-xs">Unavailable</span>}
              </td>
              <td className="px-6 py-4 text-right font-medium tabular-nums">
                {returnPercent === null ? <span className="text-muted-foreground text-xs">Unavailable</span> : <span
                  className={cn(
                    "inline-flex px-2 py-0.5 rounded-full text-xs",
                    returnPercent >= 0
                      ? "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300"
                      : "bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300",
                  )}
                >
                  {returnPercent > 0 ? "+" : ""}
                  {returnPercent.toFixed(1)}%
                </span>}
              </td>
              <td className="px-6 py-4 text-right">
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <HouseholdPriceAction holding={h} />
                  {removal.canWrite && <RecordInvestmentTransactionModal holding={h}>
                    <button type="button" className="p-1.5 hover:bg-muted rounded text-xs font-medium text-primary hover:text-primary/80">
                      Record
                    </button>
                  </RecordInvestmentTransactionModal>}
                  {removal.canWrite && isZeroQuantityHolding(h) && <button type="button" aria-label={`Review removal of ${h.security?.symbol || h.security?.name || "holding"}`} className="p-1.5 hover:bg-muted rounded text-xs font-medium text-destructive" onClick={() => removal.review(h)}>
                    Review removal
                  </button>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
