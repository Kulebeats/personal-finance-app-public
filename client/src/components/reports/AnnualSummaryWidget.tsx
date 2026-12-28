import { Card, CardContent } from "@/components/ui/card";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import {
  Loader2,
  TrendingDown,
  Wallet,
  PiggyBank,
  CreditCard,
  Landmark,
} from "lucide-react";
import { useReportsAnnual, useCurrentYearRange } from "@/hooks/use-reports";
import { useFormatters } from "@/contexts/SettingsContext";
import { userErrorMessage } from "@/lib/errorCopy";
import { annualChangePct, comparedPeriodLabel } from "@/lib/annualComparison";
import { toMoneyNumber } from "@/lib/money";
import { AnnualSummaryCard } from "./AnnualSummaryCard";
import {
  INCOME_COLOR,
  EXPENSE_COLOR,
  NET_WORTH_COLOR,
  PRIMARY_CHART_COLOR,
} from "@/features/reports";

// ============================================================================
// MAIN COMPONENT
// ============================================================================

export default function AnnualSummaryWidget() {
  const { year } = useCurrentYearRange();
  const { formatCurrency } = useFormatters();
  const { data, isLoading, isFetching, isPaused, error, refetch } = useReportsAnnual({
    year,
    compareYear: year - 1,
  });

  if (isLoading || isFetching || isPaused) {
    return (
      <Card>
        <CardContent
          role="status"
          aria-label="Loading annual summary"
          className="flex min-h-[160px] items-center justify-center"
        >
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
        </CardContent>
      </Card>
    );
  }

  if (error || !data?.totals || !Number.isInteger(data.monthsInRange) || data.monthsInRange < 1) {
    return (
      <WidgetErrorState
        title="Unable to load annual summary"
        message={userErrorMessage(error, "The annual summary could not be loaded. Try again.")}
        onRetry={() => void refetch()}
      />
    );
  }

  const { totals, comparison, monthsInRange } = data;
  const totalsValue = {
    income: toMoneyNumber(totals.income),
    expenses: toMoneyNumber(totals.expenses),
    savingsContributions: toMoneyNumber(totals.savingsContributions),
    debtPaid: toMoneyNumber(totals.debtPaid),
    netWorth: toMoneyNumber(totals.netWorth),
    savingsRate: totals.savingsRate,
    totalNetWorthChange: toMoneyNumber(totals.totalNetWorthChange),
  };
  const monthly = data.monthly ?? [];
  // An older server sends no captured change, so its months are gaps, never zeros.
  const netWorthChanges = new Map(monthly.map((month) => [month.periodStart, month.capturedNetWorthChange]));
  const sparklines = {
    income: monthly.map((m) => toMoneyNumber(m.income)),
    expenses: monthly.map((m) => toMoneyNumber(m.expenses)),
    savings: monthly.map((m) => toMoneyNumber(m.savingsContributions)),
    debt: monthly.map((m) => toMoneyNumber(m.debtPaid)),
    netWorth: Array.from({ length: 12 }, (_, index) => {
      const periodStart = data.year + "-" + String(index + 1).padStart(2, "0") + "-01";
      const change = netWorthChanges.get(periodStart);
      return change == null ? null : toMoneyNumber(change);
    }),
  };

  const cards = [
    {
      title: "Total Income",
      value: totalsValue.income,
      subtitle: `Avg ${formatCurrency(totalsValue.income / monthsInRange)} / mo`,
      changePct: annualChangePct(comparison, "income"),
      icon: <Wallet className="w-5 h-5 text-emerald-500" />,
      accentColor: INCOME_COLOR,
      sparklineData: sparklines.income,
    },
    {
      title: "Total Expenses",
      value: totalsValue.expenses,
      subtitle: `Avg ${formatCurrency(totalsValue.expenses / monthsInRange)} / mo`,
      changePct: annualChangePct(comparison, "expenses"),
      invertChange: true,
      icon: <TrendingDown className="w-5 h-5 text-rose-500" />,
      accentColor: EXPENSE_COLOR,
      sparklineData: sparklines.expenses,
    },
    {
      title: "Savings",
      value: totalsValue.savingsContributions,
      subtitle: `${totalsValue.savingsRate.toFixed(1)}% savings rate`,
      changePct: annualChangePct(comparison, "savingsContributions"),
      icon: <PiggyBank className="w-5 h-5 text-blue-500" />,
      accentColor: NET_WORTH_COLOR,
      sparklineData: sparklines.savings,
    },
    {
      title: "Debt Paid",
      value: totalsValue.debtPaid,
      subtitle: `Avg ${formatCurrency(totalsValue.debtPaid / monthsInRange)} / mo`,
      changePct: annualChangePct(comparison, "debtPaid"),
      icon: <CreditCard className="w-5 h-5 text-orange-500" />,
      accentColor: PRIMARY_CHART_COLOR,
      sparklineData: sparklines.debt,
    },
    {
      title: "Net Worth",
      value: totalsValue.netWorth,
      subtitle: `${
        totalsValue.totalNetWorthChange >= 0 ? "+" : ""
      }${formatCurrency(totalsValue.totalNetWorthChange)} YTD`,
      changePct: annualChangePct(comparison, "netWorth"),
      icon: <Landmark className="w-5 h-5 text-violet-500" />,
      accentColor: NET_WORTH_COLOR,
      sparklineData: sparklines.netWorth,
    },
  ];

  const comparedPeriod = comparedPeriodLabel(comparison);

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
        {cards.map((card) => (
          <AnnualSummaryCard
            key={card.title}
            {...card}
            formatValue={formatCurrency}
          />
        ))}
      </div>
      {comparedPeriod && <p className="text-xs text-muted-foreground">{comparedPeriod}</p>}
    </div>
  );
}
