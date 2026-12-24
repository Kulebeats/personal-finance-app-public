import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { ArrowRight, Target } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import { useGoalsSummary } from "@/hooks/useGoals";
import { moneyValueToDecimal, type MoneyDto } from "@/lib/money";
import { Link } from "wouter";
import { cn } from "@/lib/utils";
import { WidgetErrorState } from "./WidgetErrorState";
import { CircularGauge } from "./GoalsCircularGauge";
import { GoalsActivityTimeline } from "./GoalsActivityTimeline";

/**
 * Editorial-styled Goals Widget
 *
 * Design: Circular SVG gauges with elegant activity timeline
 * - Animated ring progress indicators
 * - Fraunces display font for percentages
 * - Sophisticated color palette
 * - Timeline with decorative dots
 */

export default function GoalsWidget() {
  const { formatCurrency } = useFormatters();
  const { data: summary, isLoading, error, refetch } = useGoalsSummary();

  if (error) {
    return (
      <WidgetErrorState
        title="Unable to load goals"
        message="We couldn't fetch your goals summary."
        onRetry={() => refetch()}
        className="h-full"
      />
    );
  }

  const saveUp = summary?.saveUp;
  const payDown = summary?.payDown;
  const recentActivity = summary?.recentActivity?.slice(0, 4) ?? [];

  const formatTotal = (total?: MoneyDto) =>
    formatCurrency((total?.amount ?? "0") as `${number}`, total?.currency);

  const payDownPaid = moneyValueToDecimal(payDown?.totalPaid);
  const payDownTotal = payDownPaid.plus(moneyValueToDecimal(payDown?.totalDebt));
  const payDownProgress = payDownTotal.isFinite() && payDownTotal.greaterThan(0)
    ? payDownPaid.dividedBy(payDownTotal).times(100).round().toNumber()
    : 0;

  const totalGoals = (saveUp?.total ?? 0) + (payDown?.total ?? 0);

  return (
    <Card className="col-span-1 widget-editorial border-border/30 hover-lift flex flex-col h-full overflow-hidden">
      {/* Art Deco corner flourish */}
      <div className="widget-flourish" />

      <CardHeader className="pb-3 pt-5 px-5 relative z-10">
        <div className="flex items-baseline justify-between">
          <h3 className="font-display text-lg font-semibold tracking-tight text-foreground">
            Goals
          </h3>
          <Link
            href="/goals"
            className="group flex items-center gap-1 font-body text-xs text-muted-foreground hover:text-foreground transition-colors max-md:min-h-11"
          >
            View all
            <ArrowRight className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" />
          </Link>
        </div>
        {/* Elegant separator */}
        <div className="mt-3 h-px bg-gradient-to-r from-[hsl(var(--widget-gold)/0.5)] via-[hsl(var(--border))] to-transparent" />
      </CardHeader>

      <CardContent className="flex-1 overflow-auto px-5 pb-5">
        {isLoading ? (
          <div className="space-y-4">
            <div className="flex justify-center gap-6">
              <div className="w-20 h-20 rounded-full bg-muted animate-pulse" />
              <div className="w-20 h-20 rounded-full bg-muted animate-pulse" />
            </div>
            <div className="h-4 w-32 bg-muted rounded animate-pulse mx-auto" />
          </div>
        ) : totalGoals === 0 ? (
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
          <div className="space-y-5">
            {/* Circular gauges
                Audit v2 P2: these were previously non-interactive. They
                summarize the Save Up / Pay Down goal categories rather than
                a single goal, so - unlike the activity items below, which do
                carry a goalId - they link to the Goals list rather than a
                `/goals/:id` detail. */}
            <div className="flex justify-center gap-8">
              {(saveUp?.total ?? 0) > 0 && (
                <Link
                  href="/goals"
                  aria-label="View Save Up goals"
                  className="rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <CircularGauge
                    progress={saveUp?.overallProgress ?? 0}
                    colorClass="--widget-income"
                    label="Save Up"
                    sublabel={`${saveUp?.total ?? 0} goals`}
                    delay={0}
                  />
                </Link>
              )}
              {(payDown?.total ?? 0) > 0 && (
                <Link
                  href="/goals?tab=pay_down"
                  aria-label="View Pay Down goals"
                  className="rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <CircularGauge
                    progress={payDownProgress}
                    colorClass="--widget-savings"
                    label="Pay Down"
                    sublabel={`${payDown?.total ?? 0} goals`}
                    delay={0.1}
                  />
                </Link>
              )}
            </div>

            {/* Summary stats */}
            <div className="grid grid-cols-2 gap-3">
              {(saveUp?.total ?? 0) > 0 && (
                <div
                  className={cn(
                    "p-3 rounded-xl bg-[hsl(var(--widget-income-light))]",
                    "border border-[hsl(var(--widget-income)/0.15)]",
                    "animate-count-up opacity-0 stagger-2"
                  )}
                  style={{ animationFillMode: "forwards" }}
                >
                  <p className="font-body text-[10px] uppercase tracking-[0.15em] text-muted-foreground mb-1">
                    Saved
                  </p>
                  <p className="font-display text-base font-semibold text-[hsl(var(--widget-income))]">
                    {formatTotal(saveUp?.totalSaved)}
                  </p>
                  <p className="font-body text-[10px] text-muted-foreground">
                    of {formatTotal(saveUp?.totalTarget)}
                  </p>
                </div>
              )}
              {(payDown?.total ?? 0) > 0 && (
                <div
                  className={cn(
                    "p-3 rounded-xl bg-[hsl(var(--widget-savings-light))]",
                    "border border-[hsl(var(--widget-savings)/0.15)]",
                    "animate-count-up opacity-0 stagger-3"
                  )}
                  style={{ animationFillMode: "forwards" }}
                >
                  <p className="font-body text-[10px] uppercase tracking-[0.15em] text-muted-foreground mb-1">
                    Paid
                  </p>
                  <p className="font-display text-base font-semibold text-[hsl(var(--widget-savings))]">
                    {formatTotal(payDown?.totalPaid)}
                  </p>
                  <p className="font-body text-[10px] text-muted-foreground">
                    {formatTotal(payDown?.totalDebt)} remaining
                  </p>
                </div>
              )}
            </div>

            {/* Status badges */}
            <div
              className="flex flex-wrap gap-2 animate-count-up opacity-0 stagger-4"
              style={{ animationFillMode: "forwards" }}
            >
              {(saveUp?.onTrack ?? 0) + (payDown?.onTrack ?? 0) > 0 && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 font-body text-xs font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {(saveUp?.onTrack ?? 0) + (payDown?.onTrack ?? 0)} on track
                </span>
              )}
              {(saveUp?.behind ?? 0) + (payDown?.behind ?? 0) > 0 && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 font-body text-xs font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {(saveUp?.behind ?? 0) + (payDown?.behind ?? 0)} behind
                </span>
              )}
              {(saveUp?.completed ?? 0) > 0 && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 font-body text-xs font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {saveUp?.completed} completed
                </span>
              )}
            </div>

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
