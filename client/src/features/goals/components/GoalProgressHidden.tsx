import { cn } from "@/lib/utils";
import type { Goal } from "@/hooks/useGoals";

export function isGoalProgressHidden(goal: Pick<Goal, "progressAvailability" | "currentAmount" | "targetAmount">): boolean {
  return goal.progressAvailability === "unavailable" || goal.currentAmount == null || goal.targetAmount == null;
}

export function GoalProgressHidden({ className }: { className?: string }) {
  return (
    <p className={cn("text-xs text-muted-foreground", className)}>
      Progress unavailable
    </p>
  );
}
