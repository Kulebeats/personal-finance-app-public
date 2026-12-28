/**
 * RecurringPageHeader Component
 *
 * Header with title, upcoming count, add button, and view mode toggle.
 */

import { Calendar as CalendarIcon, List, Plus, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatCurrency } from "@/lib/money";
import { isCurrencyCode } from "@shared/denomination";
import { AddTransactionModal } from "@/components/transactions/AddTransactionModal";
import { RecurringPatternsModal } from "./RecurringPatternsModal";
import type { MoneyDto } from "@shared/money";
import type { UpcomingBillsStatus } from "../hooks/useRecurringPageData";
import { hasConfirmedUpcomingBills, UpcomingBillsOfflineNotice } from "./UpcomingBillsDisplay";

interface RecurringPageHeaderProps {
  upcomingCount: number;
  upcomingTotal: MoneyDto;
  /** Upcoming payments left out of the total: amount not confirmed in `currency` (FIN-05). */
  upcomingExcluded: number;
  upcomingStatus?: UpcomingBillsStatus;
  currency: string;
  viewMode: "calendar" | "list";
  setViewMode: (mode: "calendar" | "list") => void;
}

export function RecurringPageHeader({
  upcomingCount,
  upcomingTotal,
  upcomingExcluded,
  upcomingStatus = "ready",
  currency,
  viewMode,
  setViewMode,
}: RecurringPageHeaderProps) {
  const hasCurrency = isCurrencyCode(currency);
  const confirmedUpcoming = hasConfirmedUpcomingBills(upcomingStatus);

  return (
    <div className="flex items-center justify-between">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Recurring</h1>
        {confirmedUpcoming ? (
          <p className="text-muted-foreground">
            You have{" "}
            <span className="font-bold text-foreground">{upcomingCount}</span>{" "}
            {upcomingCount === 1 ? "upcoming payment" : "upcoming payments"}
            {hasCurrency ? " totaling " : "."}
            {hasCurrency && (
              <span className="font-bold text-foreground">
                {formatCurrency(upcomingTotal)}
              </span>
            )}
          </p>
        ) : (
          <p className="text-muted-foreground">
            {upcomingStatus === "loading" ? "Loading upcoming payments…" : "Upcoming payments are unavailable."}
          </p>
        )}
        {upcomingStatus === "last-saved" && <UpcomingBillsOfflineNotice className="text-xs" />}
        {confirmedUpcoming && !hasCurrency && (
          <p role="status" className="text-xs text-muted-foreground">
            Upcoming total unavailable until the household currency is available.
          </p>
        )}
        {confirmedUpcoming && hasCurrency && upcomingExcluded > 0 && (
          <p className="text-xs text-muted-foreground">
            {upcomingExcluded === 1
              ? `1 payment is not included because its amount is not confirmed in ${currency}.`
              : `${upcomingExcluded} payments are not included because their amounts are not confirmed in ${currency}.`}
          </p>
        )}
      </div>
      <div className="flex gap-3">
        <RecurringPatternsModal>
          <button className="flex items-center gap-2 px-3 py-2 bg-secondary text-secondary-foreground rounded-md text-sm font-medium hover:bg-secondary/80 shadow-sm border border-border">
            <Sparkles className="w-4 h-4" /> Scan
          </button>
        </RecurringPatternsModal>
        <AddTransactionModal initialValues={{ isRecurring: true }}>
          <button className="flex items-center gap-2 px-3 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 shadow-sm">
            <Plus className="w-4 h-4" /> Add Recurring
          </button>
        </AddTransactionModal>
        <div className="flex items-center bg-card dark:bg-slate-800 border border-border rounded-md shadow-sm p-1">
          <button
            onClick={() => setViewMode("calendar")}
            aria-label="Calendar view"
            className={cn(
              "p-2 rounded transition-colors",
              viewMode === "calendar"
                ? "bg-muted/50 text-foreground"
                : "text-muted-foreground hover:bg-muted/30",
            )}
          >
            <CalendarIcon className="w-4 h-4" />
          </button>
          <button
            onClick={() => setViewMode("list")}
            aria-label="List view"
            className={cn(
              "p-2 rounded transition-colors",
              viewMode === "list"
                ? "bg-muted/50 text-foreground"
                : "text-muted-foreground hover:bg-muted/30",
            )}
          >
            <List className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
