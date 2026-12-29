import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import {
  useCurrentMonthRange,
  useReportsSpendingBreakdown,
} from "@/hooks/use-reports";
import { useFormatters } from "@/contexts/SettingsContext";
import { cn } from "@/lib/utils";
import { WidgetErrorState } from "./WidgetErrorState";
import { readSpendingBreakdown } from "./spendingBreakdown";

/**
 * Editorial-styled Top Merchants Widget
 *
 * Design: Dramatic leaderboard with rank badges and percentage bars
 * - Gold/Silver/Bronze treatment for top 3
 * - Animated percentage bars with gradient fills
 * - Fraunces display font for amounts
 * - Staggered entrance animations
 */

// Rank medal configurations
const RANK_STYLES = [
  {
    badge: "1",
    bgClass: "bg-gradient-to-br from-amber-400 to-amber-600",
    textClass: "text-amber-900",
    barClass: "from-amber-400 to-amber-500",
    label: "gold",
  },
  {
    badge: "2",
    bgClass: "bg-gradient-to-br from-slate-300 to-slate-400",
    textClass: "text-slate-700",
    barClass: "from-slate-400 to-slate-500",
    label: "silver",
  },
  {
    badge: "3",
    bgClass: "bg-gradient-to-br from-amber-600 to-amber-800",
    textClass: "text-amber-100",
    barClass: "from-amber-600 to-amber-700",
    label: "bronze",
  },
  {
    badge: "4",
    bgClass: "bg-muted",
    textClass: "text-muted-foreground",
    barClass: "from-muted-foreground/60 to-muted-foreground/40",
    label: "default",
  },
  {
    badge: "5",
    bgClass: "bg-muted",
    textClass: "text-muted-foreground",
    barClass: "from-muted-foreground/50 to-muted-foreground/30",
    label: "default",
  },
];

export default function TopMerchantsWidget() {
  const { from, to } = useCurrentMonthRange();
  const request = { from, to, groupBy: "merchant", limit: 5 } as const;
  const { data, isLoading, isPending, error, refetch } = useReportsSpendingBreakdown(request, { enabled: true });
  const { formatCurrency } = useFormatters();

  const waiting = isLoading || isPending;
  const breakdown = waiting || error ? null : readSpendingBreakdown(data, request);
  if (!waiting && !breakdown) {
    return (
      <WidgetErrorState
        title="Unable to load merchants"
        message="We couldn't fetch merchant spending."
        onRetry={() => { void refetch({ cancelRefetch: false }); }}
        className="h-full"
      />
    );
  }

  const maxPercent = breakdown?.items[0]?.percent ?? 0;

  return (
    <Card className="widget-editorial border-border/30 h-full min-h-0 min-w-0 flex flex-col overflow-hidden">
      {/* Art Deco corner flourish */}
      <div className="widget-flourish" />

      <CardHeader className="pb-3 pt-5 px-5 relative z-10 shrink-0">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <h3 className="font-display text-lg font-semibold tracking-tight text-foreground">
            Top Merchants
          </h3>
          <span className="font-body text-[10px] uppercase tracking-[0.15em] text-muted-foreground">
            This month
          </span>
        </div>
        {/* Elegant separator */}
        <div className="mt-3 h-px bg-gradient-to-r from-[hsl(var(--widget-gold)/0.5)] via-[hsl(var(--border))] to-transparent" />
      </CardHeader>

      <CardContent
        role="region"
        aria-label="Merchant spending"
        tabIndex={breakdown?.items.length ? 0 : undefined}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === " " || event.key === "Enter")) event.stopPropagation();
        }}
        onPointerDown={event => {
          if (event.pointerType === "touch") event.stopPropagation();
        }}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 pb-5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {waiting ? (
          <div className="flex h-full items-center justify-center">
            <div role="status" aria-label="Loading merchant spending" className="flex flex-col items-center gap-3">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              <span className="text-xs font-body text-muted-foreground tracking-wide">
                Loading merchants...
              </span>
            </div>
          </div>
        ) : breakdown && breakdown.items.length > 0 ? (
          <div className="space-y-3">
            {breakdown.items.map((item, index) => {
              const rankStyle = RANK_STYLES[index] || RANK_STYLES[4];
              const barWidth = maxPercent > 0 && item.percent > 0 && !item.value.amount.startsWith("-")
                ? Math.min((item.percent / maxPercent) * 100, 100) : 0;

              return (
                <div
                  key={item.id}
                  className={cn(
                    "group relative animate-count-up opacity-0",
                    `stagger-${index + 1}`
                  )}
                  style={{ animationFillMode: "forwards" }}
                >
                  <div
                    className={cn(
                      "relative flex items-center gap-3 p-3 rounded-xl transition-all duration-300",
                      "bg-muted/30 hover:bg-muted/50 border border-transparent hover:border-border/50"
                    )}
                  >
                    {/* Rank badge */}
                    <div
                      className={cn(
                        "flex-shrink-0 w-8 h-8 rounded-lg flex items-center justify-center",
                        "font-display font-bold text-sm shadow-sm",
                        rankStyle.bgClass,
                        rankStyle.textClass
                      )}
                    >
                      {rankStyle.badge}
                    </div>

                    {/* Merchant info */}
                    <div className="flex-1 min-w-0">
                      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                        <span className="min-w-0 font-body text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                          {item.label}
                        </span>
                        <span className="min-w-0 font-display text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                          {formatCurrency(item.value.amount, item.value.currency)}
                        </span>
                      </div>

                      {/* Percentage bar */}
                      <div className="relative">
                        <div className="percentage-bar h-1.5">
                          <div
                            className={cn(
                              "fill bg-gradient-to-r",
                              rankStyle.barClass
                            )}
                            style={{
                              width: `${barWidth}%`,
                              transitionDelay: `${index * 0.1}s`,
                            }}
                          />
                        </div>
                        <span className="absolute right-0 -top-0.5 font-body text-[10px] text-muted-foreground">
                          {item.percent.toFixed(1)}%
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Total spending footer */}
            <div className="pt-3 mt-3 border-t border-dashed border-[hsl(var(--widget-gold)/0.3)]">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <span className="min-w-0 font-body text-[10px] uppercase tracking-[0.15em] text-muted-foreground [overflow-wrap:anywhere]">
                  Total Spending
                </span>
                <span className="min-w-0 font-display text-base font-semibold text-[hsl(var(--widget-expense))] [overflow-wrap:anywhere]">
                  {formatCurrency(breakdown.total.amount, breakdown.total.currency)}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="w-16 h-16 rounded-2xl bg-muted/50 flex items-center justify-center mb-4">
              <span className="font-display text-3xl text-muted-foreground/50">
                ◇
              </span>
            </div>
            <p className="font-body text-sm text-muted-foreground mb-1">
              No merchant spend yet
            </p>
            <p className="font-body text-xs text-muted-foreground/70">
              Your top merchants will appear here
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
