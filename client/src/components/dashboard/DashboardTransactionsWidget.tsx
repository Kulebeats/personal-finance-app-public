import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  ShoppingBag,
  Coffee,
  Car,
  Home,
  Smartphone,
  ChevronRight,
  Video,
  Plane,
  Loader2,
  Receipt,
  type LucideIcon,
} from "lucide-react";
import { Link } from "wouter";
import { useFormatters } from "@/contexts/SettingsContext";
import { useTransactions } from "@/hooks/useTransactions";
import { useState } from "react";
import type { Transaction } from "@/lib/api";
import { TransactionDetailModal } from "./TransactionDetailModal";
import { WidgetErrorState } from "./WidgetErrorState";
import { dashboardTransferDirection, formatDashboardTransactionAmount } from "./dashboardTransactionDisplay";

const ICON_MAP: Record<string, LucideIcon> = {
  Entertainment: Video,
  Travel: Plane,
  Shopping: ShoppingBag,
  Clothing: ShoppingBag,
  Auto: Car,
  Transport: Car,
  Housing: Home,
  Utilities: Smartphone,
  Food: Coffee,
  Dining: Coffee,
};

export default function DashboardTransactionsWidget() {
  const { formatCurrency } = useFormatters();
  const { data, isLoading, error, refetch } = useTransactions({ limit: 5 });
  const [selectedTransaction, setSelectedTransaction] = useState<Transaction | null>(null);

  if (isLoading) {
    return (
      <Card className="shadow-sm border-border/50 bg-card h-full flex flex-col justify-center items-center p-6">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </Card>
    );
  }

  // Rendered in every state below, so a failed refresh never closes an edit in progress.
  const details = <TransactionDetailModal transaction={selectedTransaction} onClose={() => setSelectedTransaction(null)} />;

  if (error) {
    return (
      <>
        <WidgetErrorState
          title="Unable to load transactions"
          message="Failed to fetch recent activity."
          onRetry={() => refetch()}
          className="shadow-sm border-border/50 h-full"
        />
        {details}
      </>
    );
  }

  const transactions = data?.transactions || [];

  const getIcon = (categoryName?: string) => {
    if (!categoryName) return Receipt;
    for (const [key, Icon] of Object.entries(ICON_MAP)) {
      if (categoryName.includes(key)) return Icon;
    }
    return Receipt;
  };

  return (
    <>
      <Card className="flex h-full min-h-0 flex-col shadow-sm border-border/50 bg-card">
      {/* UX-02: wraps, so "All transactions" drops below the title on a narrow card instead of leaving it. */}
      <CardHeader className="flex shrink-0 flex-row flex-wrap items-center justify-between gap-2 pb-4 space-y-0">
        <div className="flex items-baseline gap-2">
          <CardTitle className="text-lg font-bold text-foreground">
            Transactions
          </CardTitle>
          <span className="text-sm text-muted-foreground">Most recent</span>
        </div>
        <Link
          href="/transactions"
          className="text-sm font-medium text-muted-foreground hover:text-foreground flex items-center gap-1 bg-muted/30 px-3 py-1 rounded-md transition-colors max-md:min-h-11"
        >
          All transactions <ChevronRight className="w-3 h-3 rotate-90" />
        </Link>
      </CardHeader>
      <CardContent className="min-h-0 flex-1 overflow-y-auto p-0" onPointerDown={event => {
        if (event.pointerType === "touch") event.stopPropagation();
      }}>
        <div className="divide-y divide-border/40">
          {transactions.length === 0 ? (
            <div className="p-6 text-center text-muted-foreground text-sm">
              No recent transactions
            </div>
          ) : (
            transactions.map((t) => {
              const direction = dashboardTransferDirection(t);
              const Icon = direction ? Receipt : getIcon(t.categoryName || undefined);
              const displayAmount = formatDashboardTransactionAmount(t, formatCurrency);
              const isIncome = t.type === "income";
              const isExpense = t.type === "expense";

              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelectedTransaction(t)}
                  className={cn(
                    "group flex w-full cursor-pointer items-center justify-between py-4 text-left transition-colors hover:bg-muted/20",
                    direction ? "gap-2 px-3 sm:px-6" : "px-6"
                  )}
                  aria-label={`View transaction ${t.name}${direction ? `, ${direction}, ${displayAmount}` : ""}`}
                >
                  {/* Left: Icon + Name */}
                  <div className={cn("flex min-w-0 items-center", direction ? "flex-1 gap-2 sm:gap-4" : "w-[40%] gap-4")}>
                    <div
                      className={cn(
                        "w-8 h-8 rounded-full flex items-center justify-center transition-colors flex-shrink-0",
                        "bg-muted text-muted-foreground group-hover:bg-background dark:group-hover:bg-slate-700 group-hover:shadow-sm"
                      )}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    {direction ? (
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <span className="block text-sm font-semibold text-foreground">{t.name}</span>
                        <span className="block text-xs text-muted-foreground">{direction}</span>
                      </div>
                    ) : <span className="font-semibold text-foreground text-sm truncate">{t.name}</span>}
                  </div>

                  {/* Center: Category Icon + Name */}
                  {!direction && <div className="flex items-center gap-2 w-[30%] text-muted-foreground">
                    <Icon className="w-3 h-3" />
                    <span className="text-sm truncate">
                      {t.categoryName || "Uncategorized"}
                    </span>
                  </div>}

                  {/* Right: Amount + Arrow */}
                  <div className={cn("flex items-center justify-end", direction ? "min-w-0 max-w-[45%] gap-2" : "w-[30%] gap-3")}>
                    <span
                      className={cn(
                        "min-w-0 font-bold text-sm [overflow-wrap:anywhere]",
                        direction && "text-right",
                        isIncome
                          ? "text-emerald-600 dark:text-emerald-400"
                          : isExpense
                          ? "text-foreground"
                          : "text-muted-foreground"
                      )}
                    >
                      {displayAmount}
                    </span>
                    <ChevronRight className={cn("w-4 h-4 text-muted-foreground/50", direction && "shrink-0")} />
                  </div>
                </button>
              );
            })
          )}
        </div>
      </CardContent>
      </Card>

      {details}
    </>
  );
}
