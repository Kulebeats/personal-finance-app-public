/**
 * ContributionsSection Component
 *
 * Displays goal contributions for the budget page.
 */

import { Target } from "lucide-react";
import { useFormatters } from "@/contexts/SettingsContext";
import { useCalendarYearMonth } from "@/lib/calendarZone";
import { parseMoney } from "@/lib/utils";
import type { Goal } from "@/hooks/useGoals";

interface ContributionsSectionProps {
  goals: Goal[];
}

export function ContributionsSection({ goals }: ContributionsSectionProps) {
  const { formatCurrency } = useFormatters();
  const { year: todayYear, month: todayMonth } = useCalendarYearMonth();

  if (goals.length === 0) return null;

  return (
    <div className="mt-6 bg-card rounded-lg border border-border shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 bg-muted/10 border-b border-border/40">
        <div className="flex items-center gap-2 text-sm font-bold text-foreground">
          <Target className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          Contributions
        </div>
        <div className="text-xs text-muted-foreground">Save Up Goals</div>
      </div>

      {/* Goals List */}
      <div className="divide-y divide-border/40">
        {goals.map((goal) => {
          const formatGoalAmount = (amount: number) => formatCurrency(amount, goal.currency);
          const current = goal.progressAvailability !== "unavailable" && goal.currentAmount != null
            ? parseMoney(goal.currentAmount)
            : null;
          const target = goal.targetAmount != null ? parseMoney(goal.targetAmount) : null;
          const remaining = current !== null && target !== null ? Math.max(0, target - current) : null;
          // The target is a DATE. Keep its entered year and month in both the calculation and label.
          const targetDate = goal.targetDate ? new Date(goal.targetDate + "T00:00:00Z") : null;
          const monthsLeft = targetDate
            ? (targetDate.getUTCFullYear() - todayYear) * 12 + (targetDate.getUTCMonth() + 1 - todayMonth) + 1
            : null;
          const monthlyTarget = remaining !== null && monthsLeft !== null
            ? remaining / Math.max(1, monthsLeft)
            : null;

          return (
            <div
              key={goal.id}
              className="grid grid-cols-12 gap-4 py-3 px-4 text-sm items-center"
            >
              <div className="col-span-5 flex items-center gap-3">
                <div className="w-7 h-7 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                  <Target className="w-3.5 h-3.5" />
                </div>
                <div>
                  <div className="font-medium text-foreground">{goal.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {current !== null && target !== null
                      ? `${formatGoalAmount(current)} of ${formatGoalAmount(target)}`
                      : target !== null
                        ? `Progress unavailable · Target: ${formatGoalAmount(target)}`
                        : "Progress unavailable"}
                  </div>
                </div>
              </div>
              <div className="col-span-3 text-right text-muted-foreground">
                {monthlyTarget !== null && monthlyTarget > 0
                  ? formatGoalAmount(Math.round(monthlyTarget))
                  : "—"}
              </div>
              <div className="col-span-2 text-right text-muted-foreground">
                {targetDate
                  ? targetDate.toLocaleDateString("en-US", {
                      month: "short",
                      year: "numeric",
                      timeZone: "UTC",
                    })
                  : "No date"}
              </div>
              <div className="col-span-2 text-right font-medium text-foreground">
                {remaining === null ? "—" : formatGoalAmount(Math.round(remaining))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
