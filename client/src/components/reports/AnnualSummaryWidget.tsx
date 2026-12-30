import Decimal from "decimal.js";
import { isCurrencyCode } from "@shared/denomination";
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
import { annualChangePct, annualNetWorthCard, comparedPeriodLabel, type AnnualReportMoney } from "@/lib/annualComparison";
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

  if (error || !data?.totals || typeof data.totals !== "object" || Array.isArray(data.totals) ||
      !isCurrencyCode(data.baseCurrency) || !Number.isSafeInteger(data.monthsInRange) || data.monthsInRange < 1) {
    return (
      <WidgetErrorState
        title="Unable to load annual summary"
        message={userErrorMessage(error, "The annual summary could not be loaded. Try again.")}
        onRetry={() => void refetch()}
      />
    );
  }

  const { totals, baseCurrency, monthsInRange, comparison: reportComparison } = data;
  const noBasis = reportComparison?.noBasis;
  const comparison = noBasis === undefined || Array.isArray(noBasis) ? reportComparison : undefined;

  const readMoney = (value: unknown): AnnualReportMoney | null => {
    if (!value || typeof value !== "object" || !("amount" in value) || !("currency" in value) ||
        value.currency !== baseCurrency || typeof value.amount !== "string" || !/^-?\d+(?:\.\d{1,2})?$/.test(value.amount)) return null;
    return { amount: value.amount as `${number}`, currency: baseCurrency };
  };

  const totalsValue = {
    income: readMoney(totals.income),
    expenses: readMoney(totals.expenses),
    savingsContributions: readMoney(totals.savingsContributions),
    debtPaid: readMoney(totals.debtPaid),
  };

  const divisor = String(monthsInRange);
  const averageSubtitle = (value: AnnualReportMoney | null) => {
    if (!value) return "Monthly average unavailable";
    // Keep enough digits in the division to round to cents only at the end.
    const Average = Decimal.clone({ precision: value.amount.length + divisor.length + 2 });
    const average = new Average(value.amount).dividedBy(divisor).toFixed(2, Decimal.ROUND_HALF_UP) as `${number}`;
    return `Avg ${formatCurrency(average, value.currency)} / mo`;
  };

  const coordinate = (value: unknown) => {
    const amount = readMoney(value);
    if (!amount) return null;
    const point = Number(amount.amount);
    return Number.isFinite(point) ? point : null;
  };
  const monthly = Array.isArray(data.monthly) ? data.monthly : [];
  // An older server sends no captured change, so its months are gaps, never zeros.
  const netWorthChanges = new Map(monthly.map((month) => [month?.periodStart, month?.capturedNetWorthChange]));
  const sparklines = {
    income: monthly.map((m) => coordinate(m?.income)),
    expenses: monthly.map((m) => coordinate(m?.expenses)),
    savings: monthly.map((m) => coordinate(m?.savingsContributions)),
    debt: monthly.map((m) => coordinate(m?.debtPaid)),
    netWorth: Array.from({ length: 12 }, (_, index) => {
      const periodStart = data.year + "-" + String(index + 1).padStart(2, "0") + "-01";
      return coordinate(netWorthChanges.get(periodStart));
    }),
  };

  const cards = [
    {
      title: "Total Income",
      value: totalsValue.income,
      subtitle: averageSubtitle(totalsValue.income),
      changePct: annualChangePct(comparison, "income"),
      icon: <Wallet className="w-5 h-5 text-emerald-500" />,
      accentColor: INCOME_COLOR,
      sparklineData: sparklines.income,
    },
    {
      title: "Total Expenses",
      value: totalsValue.expenses,
      subtitle: averageSubtitle(totalsValue.expenses),
      changePct: annualChangePct(comparison, "expenses"),
      invertChange: true,
      icon: <TrendingDown className="w-5 h-5 text-rose-500" />,
      accentColor: EXPENSE_COLOR,
      sparklineData: sparklines.expenses,
    },
    {
      title: "Savings",
      value: totalsValue.savingsContributions,
      subtitle: Number.isFinite(totals.savingsRate) ? `${totals.savingsRate.toFixed(1)}% savings rate` : "Savings rate unavailable",
      changePct: annualChangePct(comparison, "savingsContributions"),
      icon: <PiggyBank className="w-5 h-5 text-blue-500" />,
      accentColor: NET_WORTH_COLOR,
      sparklineData: sparklines.savings,
    },
    {
      title: "Debt Paid",
      value: totalsValue.debtPaid,
      subtitle: averageSubtitle(totalsValue.debtPaid),
      changePct: annualChangePct(comparison, "debtPaid"),
      icon: <CreditCard className="w-5 h-5 text-orange-500" />,
      accentColor: PRIMARY_CHART_COLOR,
      sparklineData: sparklines.debt,
    },
    {
      title: "Net Worth",
      ...annualNetWorthCard(data, readMoney, formatCurrency),
      changePct: annualChangePct(comparison, "netWorth"),
      icon: <Landmark className="w-5 h-5 text-violet-500" />,
      accentColor: NET_WORTH_COLOR,
      sparklineData: sparklines.netWorth,
    },
  ];

  const previousRange = comparison?.previousRange;
  const comparedPeriod = typeof previousRange?.from === "string" && typeof previousRange.to === "string"
    ? comparedPeriodLabel(comparison) : undefined;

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
