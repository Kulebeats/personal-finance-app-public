import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  ShoppingBag,
  Coffee,
  Car,
  Home,
  Smartphone,
  ArrowRight,
  DollarSign,
  Loader2,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { TransactionDetailModal } from "./TransactionDetailModal";
import { transactionDay } from "./transactionDay";
import { WidgetErrorState } from "./WidgetErrorState";
import { Link } from "wouter";
import { useTransactions } from "@/hooks/useTransactions";
import { useFormatters } from "@/contexts/SettingsContext";
import type { Transaction } from "@/lib/api";
import { useCalendarDay } from "@/lib/calendarZone";
import { shiftCalendarDate } from "@shared/household-calendar";
import { dashboardTransferDirection, formatDashboardTransactionAmount } from "./dashboardTransactionDisplay";

const categoryIcons: Record<string, LucideIcon> = {
  Groceries: ShoppingBag,
  "Food & Dining": Coffee,
  Transportation: Car,
  Housing: Home,
  Salary: Smartphone,
  default: DollarSign,
};

const RECENT_COUNT = 5;

function recentDayLabel(date: string, today: string, yesterday: string): string {
  if (date === today) return "Today";
  if (date === yesterday) return "Yesterday";
  return transactionDay(date).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export default function RecentTransactionsWidget() {
  const today = useCalendarDay();
  const yesterday = shiftCalendarDate(today, -1);
  const [selectedTransaction, setSelectedTransaction] = useState<Transaction | null>(null);
  const { data, isLoading: transactionsLoading, error, refetch } =
    useTransactions({ endDate: today, limit: RECENT_COUNT });
  const { formatCurrency } = useFormatters();
  const transactions = data?.transactions ?? [];

  // Rendered in every state below, so a failed refresh never closes an edit in progress.
  const details = <TransactionDetailModal transaction={selectedTransaction} onClose={() => setSelectedTransaction(null)} />;

  if (error) {
    return (
      <>
        <WidgetErrorState
          title="Unable to load transactions"
          message="Failed to fetch recent activity."
          onRetry={() => refetch()}
          className="col-span-2 shadow-sm border-border/50"
        />
        {details}
      </>
    );
  }

  return (
    <>
      <Card className="col-span-2 flex h-full min-h-0 flex-col shadow-sm border-border/50 bg-card hover:shadow-md transition-shadow duration-300">
        <CardHeader className="flex shrink-0 flex-row items-center justify-between pb-4 border-b border-border/40">
          <CardTitle className="text-base font-semibold text-foreground">
            Recent Transactions
          </CardTitle>
          <Link href="/transactions" className="inline-flex items-center max-md:min-h-11">
            <div className="text-primary text-sm font-medium hover:underline flex items-center gap-1 cursor-pointer">
              View All <ArrowRight className="w-4 h-4" />
            </div>
          </Link>
        </CardHeader>
        <CardContent className="min-h-0 flex-1 overflow-y-auto p-0" onPointerDown={event => {
          if (event.pointerType === "touch") event.stopPropagation();
        }}>
          {transactionsLoading ? (
            <div className="flex items-center justify-center h-[200px] text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : transactions.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground">
              No transactions yet. Add your first transaction!
            </div>
          ) : (
            <div className="divide-y divide-border/40">
              {transactions.map((t, i) => {
                const direction = dashboardTransferDirection(t);
                const categoryName = direction ?? (t.categoryName || "Uncategorized");
                const IconComponent = categoryIcons[categoryName] ?? categoryIcons.default;
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={cn(
                      "flex min-h-14 items-center justify-between w-full py-2 text-left",
                      direction ? "gap-2 px-3 sm:px-4" : "px-4",
                      "hover:bg-muted/50 transition-colors cursor-pointer group",
                      "focus:outline-none focus:ring-2 focus:ring-primary focus:ring-inset",
                      i % 2 === 0 ? "bg-transparent" : "bg-muted/10"
                    )}
                    onClick={() => setSelectedTransaction(t)}
                  >
                    {/* Left: Merchant + Date */}
                    <div className={cn("flex flex-col justify-center", direction ? "min-w-0 flex-1" : "w-[35%]")}>
                      <div className={cn("font-medium text-foreground text-sm", direction ? "[overflow-wrap:anywhere]" : "truncate")}>
                        {t.name}
                      </div>
                      {direction && <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{direction}</div>}
                      <div className="text-xs text-muted-foreground">
                        {recentDayLabel(t.date, today, yesterday)}
                      </div>
                    </div>

                    {/* Center: Category Icon + Name */}
                    {!direction && <div className="flex items-center justify-start gap-2 w-[35%]">
                      <div
                        className={cn(
                          "w-6 h-6 rounded-full flex items-center justify-center transition-colors shrink-0",
                          t.type === "income"
                            ? "bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400"
                            : "bg-muted text-muted-foreground group-hover:bg-background dark:group-hover:bg-slate-700 group-hover:shadow-sm"
                        )}
                      >
                        <IconComponent className="w-3.5 h-3.5" />
                      </div>
                      <span className="text-sm text-muted-foreground truncate">
                        {categoryName}
                      </span>
                    </div>}

                    {/* Right: Amount */}
                    <div
                      className={cn(
                        "min-w-0 font-bold text-base text-right [overflow-wrap:anywhere]",
                        direction ? "max-w-[45%]" : "w-[30%]",
                        t.type === "income" ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"
                      )}
                    >
                      {formatDashboardTransactionAmount(t, formatCurrency)}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {details}
    </>
  );
}
