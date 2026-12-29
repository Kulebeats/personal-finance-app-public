import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { ArrowRight, Target } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import { useGoalsSummary } from "@/hooks/useGoals";
import { moneyValueToDecimal } from "@/lib/money";
import { Link } from "wouter";
import { cn } from "@/lib/utils";
import { isCurrencyCode } from "@shared/denomination";
import { WidgetErrorState } from "./WidgetErrorState";
import { CircularGauge } from "./GoalsCircularGauge";
import { GoalsActivityTimeline } from "./GoalsActivityTimeline";

const INVESTMENT_GOALS = "/investments?tab=grz&section=goals";

type GoalTotal = { amount: `${number}`; currency: string };

function isGoalTotal(value: unknown): value is GoalTotal {
  return value !== null && typeof value === "object" && "amount" in value && "currency" in value &&
    typeof value.amount === "string" && /^-?\d+(?:\.\d{1,2})?$/.test(value.amount) && isCurrencyCode(value.currency);
}

function readTotals(first: unknown, second: unknown, partial: boolean): [GoalTotal, GoalTotal] | null {
  if (!isGoalTotal(first) || !isGoalTotal(second) || first.currency !== second.currency) return null;
  if (partial && !/[1-9]/.test(first.amount) && !/[1-9]/.test(second.amount)) return null;
  return [first, second];
}

function isGoalCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export default function GoalsWidget() {
  const { formatCurrency } = useFormatters();
  const { data: summary, isLoading, isPending, fetchStatus, error, refetch } = useGoalsSummary();
  const waiting = isLoading || isPending;
  const saveUp = summary?.saveUp;
  const payDown = summary?.payDown;
  const investment = summary?.investment;
  const hasCounts = isGoalCount(saveUp?.total) && isGoalCount(payDown?.total) &&
    (investment === undefined || isGoalCount(investment?.total));

  if (error || (!waiting && !hasCounts)) {
    return (
      <WidgetErrorState
        title="Unable to load goals"
        message="We couldn't fetch your goals summary."
        onRetry={() => refetch()}
        className="h-full"
      />
    );
  }

  const formatTotal = (total: GoalTotal) => formatCurrency(total.amount, total.currency);
  const savingsPartial = (saveUp?.excludedCount ?? 0) > 0;
  const debtPartial = (payDown?.excludedCount ?? 0) > 0;
  const savings = readTotals(saveUp?.totalSaved, saveUp?.totalTarget, savingsPartial);
  const debt = readTotals(payDown?.totalPaid, payDown?.totalDebt, debtPartial);
  const savingsPercent = saveUp?.overallProgress ?? Number.NaN;
  let payDownProgress: number | null = null;
  if (debt && !debtPartial) {
    const paid = moneyValueToDecimal(debt[0]);
    const total = paid.plus(moneyValueToDecimal(debt[1]));
    const percent = total.gt(0) ? paid.dividedBy(total).times(100).round().toNumber() : 0;
    if (Number.isFinite(percent)) payDownProgress = percent;
  }

  const categories = [
    {
      label: "Save Up", count: saveUp?.total ?? 0, href: "/goals", totals: savings, partial: savingsPartial,
      progress: savings && !savingsPartial && Number.isFinite(savingsPercent) ? savingsPercent : null,
      color: "--widget-income", tile: "bg-[hsl(var(--widget-income-light))] border-[hsl(var(--widget-income)/0.15)]",
      amountStyle: "text-[hsl(var(--widget-income))]", amountLabel: "Saved", delay: 0,
    },
    {
      label: "Pay Down", count: payDown?.total ?? 0, href: "/goals?tab=pay_down", totals: debt, partial: debtPartial,
      progress: payDownProgress,
      color: "--widget-savings", tile: "bg-[hsl(var(--widget-savings-light))] border-[hsl(var(--widget-savings)/0.15)]",
      amountStyle: "text-[hsl(var(--widget-savings))]", amountLabel: "Paid", delay: 0.1,
    },
  ].filter(category => category.count > 0);
  const investmentCount = investment?.total ?? 0;
  const activity = summary?.recentActivity;
  const recentActivity = Array.isArray(activity) ? activity.slice(0, 4).map(row =>
    isGoalTotal(row.amount) ? row : { ...row, amount: null },
  ) : [];
  const onTrack = (saveUp?.onTrack ?? 0) + (payDown?.onTrack ?? 0);
  const behind = (saveUp?.behind ?? 0) + (payDown?.behind ?? 0);
  const completed = saveUp?.completed ?? 0;

  return (
    <Card className="col-span-1 widget-editorial border-border/30 hover-lift flex h-full min-h-0 flex-col overflow-hidden">
      {/* Art Deco corner flourish */}
      <div className="widget-flourish" />

      <CardHeader className="relative z-10 shrink-0 px-5 pb-3 pt-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h3 className="font-display text-lg font-semibold tracking-tight text-foreground">
            Goals
          </h3>
          <Link
            href="/goals"
            className="group flex items-center gap-1 font-body text-xs text-muted-foreground hover:text-foreground transition-colors max-md:min-h-11"
          >
            {investmentCount > 0 ? "View saving and debt goals" : "View all"}
            <ArrowRight className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" />
          </Link>
        </div>
        {/* Elegant separator */}
        <div className="mt-3 h-px bg-gradient-to-r from-[hsl(var(--widget-gold)/0.5)] via-[hsl(var(--border))] to-transparent" />
      </CardHeader>

      <CardContent
        role="region"
        aria-label="Goals summary"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onPointerDown={event => { if (event.pointerType === "touch") event.stopPropagation(); }}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) event.stopPropagation();
        }}
      >
        {waiting ? (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            {fetchStatus === "paused" ? "Waiting for connection…" : "Loading goals…"}
          </p>
        ) : categories.length === 0 && investmentCount === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-center h-full">
            <div className="w-20 h-20 rounded-2xl bg-muted/50 flex items-center justify-center mb-4">
              <Target className="w-8 h-8 text-muted-foreground/50" />
            </div>
            <p className="font-body text-sm text-muted-foreground mb-1">
              No goals yet
            </p>
            <Link
              href="/goals"
              className="font-body text-sm text-[hsl(var(--widget-income))] hover:underline inline-flex items-center max-md:min-h-11"
            >
              Create your first goal
            </Link>
          </div>
        ) : (
          <div className="space-y-4">
            {investmentCount > 0 && (
              <Link
                href={INVESTMENT_GOALS}
                className="inline-flex items-center gap-2 rounded text-sm font-medium text-primary hover:underline max-md:min-h-11"
              >
                {investmentCount === 1 ? "1 investment goal" : `${investmentCount} investment goals`}
                <ArrowRight aria-hidden="true" className="h-3 w-3 shrink-0" />
              </Link>
            )}
            {categories.length > 0 && (
              <>
                <p className="text-xs text-muted-foreground">Visible progress only</p>
                <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2">
                  {categories.map(category => (
                    <div key={category.label} className="flex min-w-0 flex-col gap-2">
                      <Link
                        href={category.href}
                        aria-label={`View ${category.label} goals`}
                        className="rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        {category.progress !== null ? (
                          <CircularGauge progress={category.progress} colorClass={category.color} label={category.label}
                            sublabel={`${category.count} goals`} delay={category.delay} />
                        ) : (
                          <span className="block text-center text-xs font-medium">{category.label} · {category.count} goals</span>
                        )}
                      </Link>
                      <div className={cn("min-w-0 rounded-xl border p-3 [overflow-wrap:anywhere]", category.tile)}>
                        <p className="mb-1 font-body text-[10px] uppercase tracking-[0.15em] text-muted-foreground">
                          {category.amountLabel}
                        </p>
                        {category.totals ? (
                          <>
                            <p className={cn("font-display text-base font-semibold", category.amountStyle)}>
                              {formatTotal(category.totals[0])}
                            </p>
                            <p className="font-body text-[10px] text-muted-foreground">
                              {category.amountLabel === "Saved"
                                ? `of ${formatTotal(category.totals[1])}`
                                : `${formatTotal(category.totals[1])} remaining`}
                            </p>
                          </>
                        ) : <p className="text-xs text-muted-foreground">Totals unavailable</p>}
                        {category.partial && (
                          <p className="mt-2 text-xs text-muted-foreground">
                            {category.label} totals are partial because exchange rates are unavailable for some goals.
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* Status badges */}
            {(onTrack > 0 || behind > 0 || completed > 0) && <div
              className="flex flex-wrap gap-2 animate-count-up opacity-0 stagger-4"
              style={{ animationFillMode: "forwards" }}
            >
              {onTrack > 0 && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 font-body text-xs font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {onTrack} on track
                </span>
              )}
              {behind > 0 && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 font-body text-xs font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {behind} behind
                </span>
              )}
              {completed > 0 && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 font-body text-xs font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {completed} completed
                </span>
              )}
            </div>}

            {/* Activity timeline */}
            {recentActivity.length > 0 && (
              <GoalsActivityTimeline
                recentActivity={recentActivity}
                formatCurrency={formatCurrency}
              />
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
