import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  AlertCircle,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  Loader2,
} from "lucide-react";
import Decimal from "decimal.js";
import { Link } from "wouter";
import { useFormatters } from "@/contexts/SettingsContext";
import { useCurrentMonthBudgets } from "@/hooks/useBudgets";
import { isParsableMoneyString, sumMoneyValues } from "@/lib/money";
import { commonBudgetCurrency } from "@/features/budget/budgetMoneyDisplay";
import { isUnavailableFlexBudget } from "@/hooks/useUnavailableBudgets";
import { WidgetErrorState } from "./WidgetErrorState";

const STATUS_CARD =
  "relative col-span-1 flex flex-col items-center justify-center gap-4 overflow-hidden rounded-xl border border-border " +
  "bg-gradient-to-br from-background to-muted/30 p-6 text-center md:col-span-2";

export default function BudgetStatusWidget() {
  const { formatCurrency } = useFormatters();
  const {
    data: budgets, unavailableBudgets = [], budgetSystem, isLoading,
    error, refetch, settingsError, refetchSettings,
  } = useCurrentMonthBudgets();

  if (isLoading) {
    return (
      <Card className={cn(STATUS_CARD, "min-h-[200px]")}>
        <div role="status">
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-muted-foreground" />
          <span className="sr-only">Loading budget status…</span>
        </div>
      </Card>
    );
  }

  if (error || settingsError || !Array.isArray(budgets)) {
    return (
      <WidgetErrorState
        title="Unable to load budget status"
        message="We couldn't calculate your budget progress."
        onRetry={() => settingsError && !error ? refetchSettings() : refetch()}
        className="col-span-1 md:col-span-2 h-full"
      />
    );
  }

  const hasInvalidDirection = [...budgets, ...unavailableBudgets].some(({ budgetDirection }) =>
    budgetDirection !== undefined && budgetDirection !== "income" && budgetDirection !== "expense",
  );
  // The flex row covers the same expenses as the flexible categories' own rows,
  // so only one scope can supply progress.
  const hasFlexScope = budgets.some(budget => budget.isFlexBucket) || unavailableBudgets.some(isUnavailableFlexBudget);
  const showFlex = hasFlexScope && budgetSystem === "flex";
  const scopedBudgets = budgets.filter(budget =>
    budget.budgetDirection !== "income" && Boolean(budget.isFlexBucket) === showFlex,
  );
  const withheld = unavailableBudgets.some(budget =>
    budget.budgetDirection !== "income" && isUnavailableFlexBudget(budget) === showFlex,
  );
  const amounts = scopedBudgets.flatMap(({ amount, spent, rolloverIn }) =>
    rolloverIn === undefined ? [amount, spent] : [amount, spent, rolloverIn],
  );
  const currency = commonBudgetCurrency(amounts);
  const validDtoAmounts = currency !== null && amounts.every(({ amount }) => /^-?\d+(?:\.\d{1,2})?$/.test(amount));
  const validLegacyAmounts = amounts.every(amount =>
    (typeof amount === "string" || typeof amount === "number") && isParsableMoneyString(amount),
  );
  if (
    hasInvalidDirection || (hasFlexScope && budgetSystem !== "category" && budgetSystem !== "flex") ||
    withheld || (!validDtoAmounts && !validLegacyAmounts)
  ) {
    return (
      <WidgetErrorState
        title="Budget status unavailable"
        message="The selected budget's progress is unavailable."
        className="col-span-1 md:col-span-2 h-full"
      />
    );
  }

  const viewBudgets = (
    <Link
      href="/budget"
      className="group flex items-center gap-1 text-sm font-medium text-primary hover:underline max-md:min-h-11"
    >
      View budgets
      <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
    </Link>
  );
  if (scopedBudgets.length === 0) {
    return (
      <Card className={STATUS_CARD}>
        <h3 className="text-lg font-semibold text-foreground">Budget Status</h3>
        <p className="text-sm text-muted-foreground">No budgets to show</p>
        {viewBudgets}
      </Card>
    );
  }

  // The scalar-only legacy caller still uses the numeric formatter path.
  const formatTotal = (amount: Decimal) => formatCurrency(
    currency === null ? amount.toNumber() : amount.toFixed(2) as `${number}`,
    currency ?? undefined,
  );
  const totalCarried = sumMoneyValues(scopedBudgets.map(budget => budget.rolloverIn));
  const totalBudget = sumMoneyValues(scopedBudgets.map(budget => budget.amount)).plus(totalCarried);
  const totalSpent = sumMoneyValues(scopedBudgets.map(budget => budget.spent));
  const carriedNote = totalCarried.isZero() ? null : totalCarried.gt(0)
    ? `Includes ${formatTotal(totalCarried)} carried over`
    : `Less ${formatTotal(totalCarried.abs())} overspent earlier`;

  const roundedPercent = totalBudget.gt(0)
    ? totalSpent.times(100).div(totalBudget).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    : totalSpent.gt(0) || totalBudget.lt(0) ? 100 : 0;
  const percentage = Decimal.max(0, Decimal.min(100, roundedPercent)).toNumber();

  // Logic from PDF:
  // Green: Under budget (0-70%)
  // Yellow: Approaching limit (70-90%)
  // Red: Nearly used or over budget (90%+)

  let statusColor = "bg-emerald-500";
  let statusTextColor = "text-emerald-600 dark:text-emerald-400";
  let statusBgColor = "bg-emerald-50 dark:bg-emerald-900/30";
  let statusMessage = "You are on track.";
  let Icon = CheckCircle2;

  if (percentage >= 90) {
    statusColor = "bg-rose-500";
    statusTextColor = "text-rose-600 dark:text-rose-400";
    statusBgColor = "bg-rose-50 dark:bg-rose-900/30";
    statusMessage = totalSpent.gt(totalBudget) ? "You are over budget." : "You have almost used your budget.";
    Icon = AlertCircle;
  } else if (percentage >= 70) {
    statusColor = "bg-amber-500";
    statusTextColor = "text-amber-600 dark:text-amber-400";
    statusBgColor = "bg-amber-50 dark:bg-amber-900/30";
    statusMessage = "You are approaching your limit.";
    Icon = AlertTriangle;
  }

  return (
    <Card
      role="region"
      aria-label="Budget progress"
      tabIndex={0}
      className={cn(
        STATUS_CARD,
        "block h-full min-h-0 overflow-y-auto p-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
      onKeyDown={event => {
        if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) event.stopPropagation();
      }}
      onPointerDown={event => {
        if (event.pointerType === "touch") event.stopPropagation();
      }}
    >
      <div className="flex min-h-full min-w-0 flex-col items-center justify-center gap-4 p-6">
        <div className={cn("absolute top-0 left-0 h-1 w-full", statusColor)} />
        <div
          className={cn(
            "mb-1 flex h-12 w-12 shrink-0 items-center justify-center rounded-full",
            statusBgColor,
            statusTextColor,
          )}
        >
          <Icon className="w-6 h-6" />
        </div>

        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h3 className="text-lg font-semibold text-foreground">Budget Status</h3>
          <p className="mx-auto mt-1 max-w-xs text-sm text-muted-foreground">
            You've spent{" "}
            <span className="font-bold text-foreground">{formatTotal(totalSpent)}</span>{" "}
            of your{" "}
            <span className="font-bold text-foreground">{formatTotal(totalBudget)}</span>{" "}
            {showFlex ? "flex budget." : "monthly budget."}
          </p>
          {carriedNote && <p className="mt-1 text-xs text-muted-foreground">{carriedNote}</p>}
          <p className={cn("mt-1 text-sm font-medium", statusTextColor)}>{statusMessage}</p>
        </div>

        <div
          role="progressbar"
          aria-label="Budget used"
          aria-valuenow={percentage}
          className="relative h-3 w-full max-w-sm shrink-0 overflow-hidden rounded-full border border-border/50 bg-muted/50 shadow-inner"
        >
          <div
            className={cn("h-full rounded-full transition-all duration-500", statusColor)}
            style={{ width: `${percentage}%` }}
          />
        </div>
        {viewBudgets}
      </div>
    </Card>
  );
}
