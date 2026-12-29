import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ArrowRight, Loader2 } from "lucide-react";
import Decimal from "decimal.js";
import { Link } from "wouter";
import { useFormatters } from "@/contexts/SettingsContext";
import {
  useReportsCashflow,
  useCurrentMonthRange,
  useLastNMonthsRange,
  useCurrentYearRange,
} from "@/hooks/use-reports";
import { moneyValueToDecimal } from "@/lib/money";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useState } from "react";
import { WidgetErrorState } from "./WidgetErrorState";
import { isCashflowMoney } from "./cashflowMoney";

export default function DashboardBudgetWidget() {
  const { formatCurrency } = useFormatters();
  const { from: monthFrom, to: monthTo } = useCurrentMonthRange();
  const { from: last3From, to: last3To } = useLastNMonthsRange(3);
  const { from: yearFrom, to: yearTo, year } = useCurrentYearRange();
  const [rangeKey, setRangeKey] = useState<"month" | "last3" | "year">("month");

  const rangeOptions = {
    month: {
      label: new Date(`${monthFrom}T00:00:00Z`).toLocaleDateString("default", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }),
      from: monthFrom,
      to: monthTo,
    },
    last3: {
      label: "Last 3 months",
      from: last3From,
      to: last3To,
    },
    year: {
      label: `Year ${year}`,
      from: yearFrom,
      to: yearTo,
    },
  };

  const selectedRange = rangeOptions[rangeKey];
  const { from, to } = selectedRange;
  const interval = "month";
  const { data, isLoading, isPending, error, refetch } = useReportsCashflow({ from, to, interval });

  if (isLoading || isPending) {
    return (
      <Card className="shadow-sm border-border/50 bg-card h-full flex flex-col justify-center items-center p-6">
        <div role="status" aria-label="Loading budget summary">
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </Card>
    );
  }

  const range = data?.range;
  const currency = range?.baseCurrency;
  const income = data?.totals?.income;
  const expenses = data?.totals?.expenses;
  const netFlow = data?.totals?.savings;
  if (error || !range || range.from !== from || range.to !== to || range.interval !== interval ||
    !isCashflowMoney(income, currency) || !isCashflowMoney(expenses, currency) || !isCashflowMoney(netFlow, currency)) {
    return (
      <WidgetErrorState
        title="Unable to load budget summary"
        message="We couldn't fetch income and expense totals."
        onRetry={() => { void refetch(); }}
        className="shadow-sm border-border/50 h-full"
      />
    );
  }

  const incomeValue = moneyValueToDecimal(income);
  const expenseMagnitude = moneyValueToDecimal(expenses).abs();
  const hasIncome = incomeValue.gt(0);
  const netIsNegative = netFlow.amount.startsWith("-");
  // Match Math.round at a half tie, including for losses, without rounding the operands to floats.
  const savingsRate = hasIncome
    ? moneyValueToDecimal(netFlow).times(100).div(incomeValue).toDecimalPlaces(0, Decimal.ROUND_HALF_CEIL).toFixed(0)
    : "0";
  const expensePercent = hasIncome
    ? Decimal.min(expenseMagnitude.times(100).div(incomeValue), 100).toFixed()
    : expenseMagnitude.gt(0) ? "100" : "0";

  return (
    <Card className="shadow-sm border-border/50 bg-card h-full flex flex-col">
      {/* UX-02: wraps, so the link and range picker drop below the title on a narrow card instead of leaving it. */}
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2 space-y-0 shrink-0">
        <div className="flex items-center gap-2">
          <div className="h-6 w-1 bg-emerald-500 rounded-full"></div>
          <CardTitle className="text-lg font-bold text-foreground">
            Budget{" "}
            <span className="text-muted-foreground font-normal ml-1">
              {selectedRange.label}
            </span>
          </CardTitle>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* Audit v2 P2: this widget had no way to drill into the Budget
              page - link out, matching the "View All" convention used by
              sibling dashboard widgets. */}
          <Link
            href="/budget"
            className="group flex items-center gap-1 text-xs font-medium text-primary hover:underline max-md:min-h-11"
          >
            View Budget
            <ArrowRight className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" />
          </Link>
          <Select
            value={rangeKey}
            onValueChange={(value) =>
              setRangeKey(value as "month" | "last3" | "year")
            }
          >
            <SelectTrigger aria-label="Budget period" className="h-8 w-[140px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="month">This month</SelectItem>
              <SelectItem value="last3">Last 3 months</SelectItem>
              <SelectItem value="year">Year</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="space-y-8 mt-2">
        {/* Income */}
        <div className="space-y-2">
          <div className="flex justify-between text-sm font-medium">
            <span>Income</span>
          </div>
          <div className="h-3 w-full bg-muted/50 rounded-full overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full shadow-[0_0_10px_rgba(16,185,129,0.3)]"
              style={{ width: "100%" }}
            />
          </div>
          <div className="text-sm font-bold text-foreground mt-1">
            {formatCurrency(income.amount, income.currency)}{" "}
            <span className="font-medium text-muted-foreground">earned</span>
          </div>
        </div>

        {/* Expenses */}
        <div className="space-y-2">
          <div className="flex justify-between text-sm font-medium">
            <span>Expenses</span>
          </div>
          <div className="h-3 w-full bg-muted/50 rounded-full overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full shadow-[0_0_10px_rgba(16,185,129,0.3)] transition-all duration-500"
              style={{ width: `${expensePercent}%` }}
            />
          </div>
          <div className="text-sm font-bold text-foreground mt-1">
            {formatCurrency(expenseMagnitude.toFixed() as `${number}`, expenses.currency)}{" "}
            <span className="font-medium text-muted-foreground">spent</span>
          </div>
        </div>

        {/* Net */}
        <div className="rounded-lg border border-border/60 bg-muted/30 p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Net cashflow</span>
            <span
              className={
                netIsNegative
                  ? "text-rose-600 dark:text-rose-400 font-semibold"
                  : "text-emerald-600 dark:text-emerald-400 font-semibold"
              }
            >
              {netIsNegative ? "" : "+"}
              {formatCurrency(netFlow.amount, netFlow.currency)}
            </span>
          </div>
          <div className="flex items-center justify-between mt-1 text-xs text-muted-foreground">
            <span>Savings rate</span>
            <span className="font-medium">{savingsRate}%</span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
