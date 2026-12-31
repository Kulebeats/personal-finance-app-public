/**
 * GoalsProgressWidget - Core widget showing goals tracking
 *
 * Displays progress towards financial goals with visual progress bars
 */

import React from "react";
import { WidgetCard, WidgetEmptyState } from "./shared/WidgetCard";
import { useReportsGoalsProgress } from "@/hooks/use-reports";
import { WidgetErrorState } from "@/components/dashboard/WidgetErrorState";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { Target, CheckCircle2, Clock, AlertTriangle } from "lucide-react";
import { isZeroMoneyDto, type MoneyDto } from "@/lib/money";
import { isCurrencyCode } from "@shared/denomination";

// ============================================================================
// GOAL ITEM COMPONENT
// ============================================================================

function hasNativeAmount(money: MoneyDto | null | undefined): money is MoneyDto {
  return isCurrencyCode(money?.currency?.toUpperCase());
}

function formatGoalAmount({ amount, currency }: MoneyDto, compact = false) {
  const whole = compact && amount.endsWith(".00");
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    ...(whole ? { minimumFractionDigits: 0, maximumFractionDigits: 0 } : {}),
  }).format(amount as `${number}`);
}

function GoalItem({
  name,
  type,
  targetAmount,
  currentAmount,
  progress,
  onTrack,
  monthlyRequired,
}: {
  name: string;
  type: "save_up" | "pay_down" | "investment";
  targetAmount: MoneyDto;
  currentAmount: MoneyDto;
  progress: number;
  onTrack: boolean;
  monthlyRequired?: MoneyDto | null;
}) {
  const isComplete = progress >= 100;
  const isPayDown = type === "pay_down";

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium truncate">{name}</span>
          {isComplete ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
          ) : onTrack ? (
            <Clock className="h-3.5 w-3.5 text-blue-500" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
          )}
        </div>
        <span className="text-xs text-muted-foreground">
          {Math.min(progress, 100).toFixed(0)}%
        </span>
      </div>

      <Progress
        value={Math.min(progress, 100)}
        className={cn(
          "h-2",
          isComplete && "bg-emerald-100 [&>div]:bg-emerald-500"
        )}
      />

      <div className="flex justify-between text-xs text-muted-foreground">
        {isPayDown ? (
          <span>{formatGoalAmount(currentAmount)} remaining</span>
        ) : (
          <>
            <span>{formatGoalAmount(currentAmount, true)} saved</span>
            <span>of {formatGoalAmount(targetAmount, true)}</span>
          </>
        )}
      </div>

      {!isComplete && !isPayDown && hasNativeAmount(monthlyRequired) && !isZeroMoneyDto(monthlyRequired) && (
        <p className="text-xs text-muted-foreground">
          {formatGoalAmount(monthlyRequired, true)}/mo needed
        </p>
      )}
    </div>
  );
}

/** An explicit target can still be shown when progress is unavailable. */
function UnavailableGoalItem({ name, targetAmount }: { name: string; targetAmount: MoneyDto | null }) {
  return (
    <div className="space-y-1">
      <span className="text-sm font-medium truncate block">{name}</span>
      <p className="text-xs text-muted-foreground">
        Progress unavailable
      </p>
      {hasNativeAmount(targetAmount) && (
        <p className="text-xs text-muted-foreground">Target: {formatGoalAmount(targetAmount)}</p>
      )}
    </div>
  );
}

// ============================================================================
// MAIN WIDGET
// ============================================================================

export function GoalsProgressWidget({
  className,
  onHide,
}: {
  className?: string;
  onHide?: () => void;
}) {
  const { data, isLoading, fetchStatus, error, refetch } = useReportsGoalsProgress({});
  const paused = fetchStatus === "paused";
  const confirmed = !paused && !isLoading && !error && Array.isArray(data?.goals) ? data : undefined;

  return (
    <WidgetCard
      title="Goals Progress"
      description={
        confirmed?.summary ? `${confirmed.summary.onTrackCount} on track` : undefined
      }
      icon={<Target className="h-4 w-4 text-primary" />}
      isLoading={isLoading && !paused}
      className={className}
      onHide={onHide}
    >
      {paused ? (
        <p role="status" className="p-4 text-center text-sm text-muted-foreground">Waiting for a connection to load goals.</p>
      ) : !confirmed ? (
        <WidgetErrorState
          title="Unable to load goals progress"
          onRetry={() => { void refetch(); }}
          className="border-none shadow-none"
        />
      ) : confirmed.goals.length > 0 ? (
        <div className="space-y-4">
          {confirmed.goals.slice(0, 4).map((goal) =>
            goal.progressAvailability === "unavailable" || goal.progress === null ||
            !hasNativeAmount(goal.currentAmount) || !hasNativeAmount(goal.targetAmount) ? (
              <UnavailableGoalItem
                key={goal.id}
                name={goal.name}
                targetAmount={goal.type === "pay_down" ? null : goal.targetAmount}
              />
            ) : (
              <GoalItem
                key={goal.id}
                name={goal.name}
                type={goal.type}
                targetAmount={goal.targetAmount}
                currentAmount={goal.currentAmount}
                progress={goal.progress}
                onTrack={goal.onTrack === true}
                monthlyRequired={goal.monthlyRequired}
              />
            ),
          )}

          {confirmed.goals.length > 4 && (
            <p className="text-xs text-muted-foreground text-center">
              +{confirmed.goals.length - 4} more goals
            </p>
          )}
        </div>
      ) : (
        <WidgetEmptyState
          title="No goals set"
          description="Create a goal to see progress here"
          icon={<Target className="h-8 w-8" />}
        />
      )}
    </WidgetCard>
  );
}
