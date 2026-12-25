import { Link } from "wouter";
import type { useFormatters } from "@/contexts/SettingsContext";
import type { GoalsSummaryResponse } from "@/hooks/useGoals";
import { isPositive } from "@/lib/money";
import { cn } from "@/lib/utils";

/**
 * GoalsActivityTimeline - Extracted from GoalsWidget (Rule 2 LOC)
 * The "Recent Activity" list; rendered only when there is activity.
 */
const ACTIVITY_LABELS: Record<string, string> = {
  contribution_added: "Contribution",
  goal_created: "Created",
  goal_updated: "Updated",
  goal_completed: "Completed",
  goal_reopened: "Reopened",
  goal_archived: "Archived",
  goal_unarchived: "Restored",
  transfer_in: "Transfer in",
  transfer_out: "Transfer out",
  transaction_linked: "Linked",
  transaction_unlinked: "Unlinked",
  account_assigned: "Assigned",
  account_unassigned: "Unassigned",
  balance_synced: "Synced",
  status_changed: "Status",
  milestone_reached: "Milestone",
};

function formatActivityDate(dateStr: string | null): string {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

interface GoalsActivityTimelineProps {
  recentActivity: GoalsSummaryResponse["recentActivity"];
  formatCurrency: ReturnType<typeof useFormatters>["formatCurrency"];
}

export function GoalsActivityTimeline({
  recentActivity,
  formatCurrency,
}: GoalsActivityTimelineProps) {
  return (
    <div className="pt-4 border-t border-dashed border-[hsl(var(--widget-gold)/0.3)]">
      <p className="font-body text-[10px] uppercase tracking-[0.15em] text-muted-foreground mb-3">
        Recent Activity
      </p>
      <div className="space-y-0">
        {recentActivity.map((activity, idx) => (
          // Audit v2 P2: activity rows previously had no way to
          // reach the goal they describe - link each one to its
          // /goals/:id detail.
          <Link
            key={idx}
            href={`/goals/${activity.goalId}`}
            className={cn(
              "relative block pl-5 py-2 animate-count-up opacity-0 hover:bg-muted/30 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
              `stagger-${idx + 1}`
            )}
            style={{ animationFillMode: "forwards" }}
          >
            {/* Timeline dot and line */}
            <div className="absolute left-0 top-3 w-2 h-2 rounded-full bg-[hsl(var(--widget-gold))]" />
            {idx < recentActivity.length - 1 && (
              <div className="absolute left-[3px] top-5 w-0.5 h-full bg-gradient-to-b from-[hsl(var(--border))] to-transparent" />
            )}

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-body text-xs font-medium text-foreground truncate max-w-[100px]">
                  {activity.goalName}
                </span>
                <span className="font-body text-[10px] text-muted-foreground">
                  {ACTIVITY_LABELS[activity.activityType] ??
                    activity.activityType}
                </span>
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                {activity.amount && isPositive(activity.amount) && (
                  <span className="font-display text-xs font-medium text-[hsl(var(--widget-income))]">
                    +{formatCurrency(activity.amount.amount as `${number}`, activity.amount.currency)}
                  </span>
                )}
                <span className="font-body text-[10px] text-muted-foreground/70">
                  {formatActivityDate(activity.createdAt)}
                </span>
              </div>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
