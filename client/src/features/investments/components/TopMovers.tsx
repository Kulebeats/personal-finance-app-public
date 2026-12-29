import { Card } from "@/components/ui/card";
import { TrendingUp } from "lucide-react";
import { UNIT_PRICE_DIGITS } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Holding } from "@/hooks/useInvestments";
import { holdingPrice, holdingReturnPercent, type InvestmentCurrencyFormatter } from "../holding-valuation";

interface TopMoversProps {
  holdings: Holding[];
  formatCurrency: InvestmentCurrencyFormatter;
}

export function TopMovers({
  holdings,
  formatCurrency,
}: TopMoversProps) {
  const returns = holdings.map(holding => ({ holding, percent: holdingReturnPercent(holding) }));
  const movers = returns.flatMap(({ holding, percent }) =>
    percent !== null && Math.abs(percent) > 1 ? [{ holding, percent }] : [],
  ).sort((a, b) => Math.abs(b.percent) - Math.abs(a.percent)).slice(0, 3);
  const unavailableCount = returns.filter(({ percent }) => percent === null).length;
  const emptyMessage = unavailableCount === 0 ? "No significant movers"
    : unavailableCount === holdings.length ? "Returns unavailable" : "Some returns are unavailable";

  return (
    <Card className="p-5 shadow-sm border-border">
      <h3 className="font-semibold mb-4 flex items-center gap-2">
        <TrendingUp className="w-4 h-4 text-emerald-600" /> Top Movers
      </h3>
      <div className="space-y-4">
        {movers.length > 0 ? (
          movers.map(({ holding: h, percent }) => {
            const price = holdingPrice(h);
            return (
              <div key={h.id} className="flex justify-between items-center">
                <div>
                  <div className="font-bold">{h.security?.symbol ?? "N/A"}</div>
                  <div className="text-xs text-muted-foreground">
                    {price ? formatCurrency(price.amount, price.currency, UNIT_PRICE_DIGITS) : "No price"}
                  </div>
                </div>
                <div
                  className={cn(
                    "text-sm font-medium px-2 py-1 rounded",
                    percent > 0
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-rose-50 text-rose-700"
                  )}
                >
                  {percent > 0 ? "+" : ""}
                  {percent.toFixed(1)}%
                </div>
              </div>
            );
          })
        ) : (
          <p className="text-muted-foreground text-sm">{emptyMessage}</p>
        )}
      </div>
    </Card>
  );
}
