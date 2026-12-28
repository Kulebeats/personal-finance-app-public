/**
 * RecurringSummary Component
 *
 * Summary cards showing recurring totals and upcoming bills.
 */

import { Check } from "lucide-react";
import { Card } from "@/components/ui/card";
import { formatCurrency } from "@/lib/money";
import { isCurrencyCode } from "@shared/denomination";
import type { RecurringTransaction } from "@/hooks/useRecurring";
import type { MoneyDto } from "@shared/money";
import type { UpcomingBillsStatus } from "../hooks/useRecurringPageData";
import { hasConfirmedUpcomingBills, UpcomingBillDate, UpcomingBillsFeedback } from "./UpcomingBillsDisplay";

interface RecurringSummaryProps {
  totalRecurring: MoneyDto;
  /** Rules left out of the totals because their amount is not in `currency` (FIN-05). */
  excludedCount?: number;
  billsTotal: MoneyDto;
  incomeTotal: MoneyDto;
  monthName: string;
  currency: string;
  upcomingBills: RecurringTransaction[];
  upcomingStatus?: UpcomingBillsStatus;
  onRetryUpcoming?: () => void;
  recurringCount: number;
  onViewAll: () => void;
}

export function RecurringSummary({
  totalRecurring,
  excludedCount = 0,
  billsTotal,
  incomeTotal,
  monthName,
  currency,
  upcomingBills,
  upcomingStatus = "ready",
  onRetryUpcoming,
  recurringCount,
  onViewAll,
}: RecurringSummaryProps) {
  const hasCurrency = isCurrencyCode(currency);
  const confirmedUpcoming = hasConfirmedUpcomingBills(upcomingStatus);

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">Selected calendar month {monthName}</p>

      {/* Total Card */}
      <Card className="p-6 bg-primary/5 border-primary/20 shadow-sm">
        <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider mb-2">
          Total Recurring
        </h3>
        {hasCurrency ? (
          <>
            <div className="text-3xl font-bold text-foreground mb-1">
              {formatCurrency(totalRecurring)}
            </div>
            <div className="text-sm text-muted-foreground">
              One amount per rule, regardless of payment frequency.
            </div>
            {excludedCount > 0 && (
              <p className="mt-2 text-xs text-muted-foreground">
                {excludedCount === 1
                  ? `1 rule is not included because its amount is not confirmed in ${currency}.`
                  : `${excludedCount} rules are not included because their amounts are not confirmed in ${currency}.`}
              </p>
            )}
            <div className="mt-4 pt-4 border-t border-primary/10 flex justify-between text-sm">
              <span className="text-muted-foreground">Bills</span>
              <span className="font-medium">{formatCurrency(billsTotal)}</span>
            </div>
            <div className="mt-2 flex justify-between text-sm">
              <span className="text-muted-foreground">Income</span>
              <span className="font-medium text-chart-income">
                {formatCurrency(incomeTotal)}
              </span>
            </div>
          </>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Totals are unavailable until the household currency is available.
          </p>
        )}
      </Card>

      {/* Upcoming Bills */}
      <Card className="shadow-sm border-border overflow-hidden">
        <div className="p-4 border-b border-border bg-muted/30 flex justify-between items-center">
          <h3 className="font-semibold text-foreground">Upcoming Bills</h3>
          <button
            type="button"
            onClick={onViewAll}
            disabled={!confirmedUpcoming}
            className="text-xs text-primary font-medium enabled:hover:underline disabled:opacity-50"
          >
            View All
          </button>
        </div>
        {!confirmedUpcoming ? (
          <UpcomingBillsFeedback status={upcomingStatus} onRetry={onRetryUpcoming} />
        ) : (
          <div className="divide-y divide-border/50" data-testid="upcoming-bills-list">
            {upcomingBills.slice(0, 4).map((item) => (
              <div
                key={item.id}
                data-testid="upcoming-bill-item"
                className="p-4 flex items-center justify-between hover:bg-muted/20 group"
              >
                <div className="flex items-center gap-3">
                  <UpcomingBillDate
                    date={item.nextDueDate}
                    className="bg-card shadow-sm transition-colors group-hover:border-primary/40 dark:bg-slate-800"
                  />
                  <div>
                    <div className="font-medium text-foreground">
                      {item.name}
                    </div>
                    <div className="text-xs text-muted-foreground capitalize">
                      {item.type}
                    </div>
                  </div>
                </div>
                <div className="font-semibold text-foreground">
                  {formatCurrency(item.amount)}
                </div>
              </div>
            ))}
            {upcomingBills.length === 0 && (
              <div className="p-4 text-center text-muted-foreground">
                No upcoming bills
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Status Card */}
      {recurringCount > 0 && (
        <Card className="p-4 shadow-sm bg-chart-income/10 border-chart-income/20">
          <div className="flex gap-3">
            <div className="p-2 bg-chart-income/20 rounded-full h-fit text-chart-income">
              <Check className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-foreground text-sm">
                All Scheduled
              </h3>
              <p className="text-xs text-muted-foreground mt-1">
                You have {recurringCount} recurring transactions set up.
              </p>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
