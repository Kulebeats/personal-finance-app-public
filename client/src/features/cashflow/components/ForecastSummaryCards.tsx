import { Card } from "@/components/ui/card";
import { TrendingUp, ArrowUpRight, ArrowDownRight, Wallet } from "lucide-react";
import { formatCurrency } from "@/lib/money";

export interface ForecastSummary {
  avgIncome: number;
  avgExpenses: number;
  avgSavings: number;
  savingsRate: number;
  periodCount: number;
}

interface ForecastSummaryCardsProps {
  forecastSummary: ForecastSummary;
  currency: string;
}

/** Projected monthly averages under the forecast chart. Extracted unchanged from ForecastTab. */
export function ForecastSummaryCards({
  forecastSummary,
  currency,
}: ForecastSummaryCardsProps) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <Card className="p-4 border-border shadow-sm">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-emerald-100 dark:bg-emerald-900/30">
            <ArrowUpRight className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Avg. Monthly Income</p>
            <p className="text-lg font-semibold text-emerald-600 dark:text-emerald-400">
              {formatCurrency(forecastSummary.avgIncome, currency)}
            </p>
          </div>
        </div>
      </Card>

      <Card className="p-4 border-border shadow-sm">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-rose-100 dark:bg-rose-900/30">
            <ArrowDownRight className="w-5 h-5 text-rose-600 dark:text-rose-400" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Avg. Monthly Expenses</p>
            <p className="text-lg font-semibold text-rose-600 dark:text-rose-400">
              {formatCurrency(forecastSummary.avgExpenses, currency)}
            </p>
          </div>
        </div>
      </Card>

      <Card className="p-4 border-border shadow-sm">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-blue-100 dark:bg-blue-900/30">
            <Wallet className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Avg. Monthly Savings</p>
            <p className={`text-lg font-semibold ${
              forecastSummary.avgSavings >= 0
                ? "text-blue-600 dark:text-blue-400"
                : "text-rose-600 dark:text-rose-400"
            }`}>
              {formatCurrency(forecastSummary.avgSavings, currency)}
            </p>
          </div>
        </div>
      </Card>

      <Card className="p-4 border-border shadow-sm">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-violet-100 dark:bg-violet-900/30">
            <TrendingUp className="w-5 h-5 text-violet-600 dark:text-violet-400" />
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Projected Savings Rate</p>
            <p className={`text-lg font-semibold ${
              forecastSummary.savingsRate >= 0
                ? "text-violet-600 dark:text-violet-400"
                : "text-rose-600 dark:text-rose-400"
            }`}>
              {forecastSummary.savingsRate.toFixed(1)}%
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}
