import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useFormatters } from "@/contexts/SettingsContext";
import { MilestoneModal } from "./MilestoneModal";
import {
  useNotifications,
  useMarkAsRead,
  type Notification,
} from "@/hooks/useNotifications";
import { useGoal } from "@/hooks/useGoals";
import { NOTIFICATION_TYPES } from "@shared/notificationTypes";
import { parseMoney } from "@/lib/utils";
import { isGoalProgressHidden } from "./GoalProgressHidden";

function parseAmount(value?: string | null) {
  return parseMoney(value);
}

function extractGoalId(notification: Notification) {
  const metadata = notification.metadata;
  if (metadata && typeof metadata === "object") {
    const goalId = (metadata as Record<string, unknown>).goalId;
    if (typeof goalId === "string" && goalId.length > 0) {
      return goalId;
    }
  }

  if (notification.actionUrl) {
    const match = notification.actionUrl.match(/\/goals\/([^/]+)/);
    if (match) return match[1];
  }

  return null;
}

function extractMilestone(notification: Notification) {
  if (notification.type === NOTIFICATION_TYPES.GOAL_ACHIEVED) {
    return 100;
  }

  if (notification.type !== NOTIFICATION_TYPES.GOAL_PROGRESS) {
    return null;
  }

  const metadata = notification.metadata;
  if (!metadata || typeof metadata !== "object") {
    return null;
  }

  const milestone = (metadata as Record<string, unknown>).milestone;
  if (typeof milestone === "number") return milestone;
  if (typeof milestone === "string") {
    const parsed = Number(milestone);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

const notificationOptions = { limit: 20, unreadOnly: true };

export function GoalMilestoneModal() {
  const client = useQueryClient();
  const notifications = useNotifications(notificationOptions);
  const markAsRead = useMarkAsRead();
  const { formatCurrency } = useFormatters();
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const notices = Array.isArray(notifications.data) ? notifications.data : [];
  const activeNotification = notices.find((notice) =>
    !notice.isRead && !dismissedIds.has(notice.id) && !!extractMilestone(notice) && !!extractGoalId(notice)
  );
  const goalId = activeNotification ? extractGoalId(activeNotification) : null;
  const milestone = activeNotification ? extractMilestone(activeNotification) : null;
  // Learn about refusal or redaction in the open Goals screen without making an
  // extra ordinary GET for every notice.
  const ordinary = useGoal(goalId ?? "", { observeOnly: true });
  const ordinaryGoal = ordinary.isSuccess && !ordinary.isAccessDenied &&
    !ordinary.isInvalidated && ordinary.data?.id === goalId ? ordinary.data : undefined;
  const redactedGoal = ordinaryGoal && isGoalProgressHidden(ordinaryGoal) ? ordinaryGoal : undefined;
  const ordinaryUnavailable = ordinary.isAccessDenied ||
    (ordinary.isSuccess && ordinary.isInvalidated) || redactedGoal !== undefined;
  const sourceChecking = notifications.fetchStatus !== "idle" || ordinary.fetchStatus !== "idle";
  const canVerify = notifications.isSuccess && !sourceChecking && !ordinaryUnavailable;

  const noticeRevision = client.getQueryState(["notifications", notificationOptions])?.dataUpdateCount ?? 0;
  const goalRead = useGoal(goalId ?? "", activeNotification ? {
    milestoneNoticeId: activeNotification.id,
    noticeRevision,
    ordinaryRevision: ordinary.acceptedUpdates,
    enabled: canVerify,
  } : undefined);

  if (!activeNotification || milestone === null) return null;

  const dismiss = () => setDismissedIds((current) => new Set([...current, activeNotification.id]));
  const checking = sourceChecking || (canVerify && (goalRead.fetchStatus !== "idle" || goalRead.isPending));
  const confirmed = canVerify && !checking && goalRead.isSuccess &&
    !goalRead.isAccessDenied && !goalRead.isInvalidated && goalRead.data?.id === goalId;
  const goal = confirmed ? goalRead.data : undefined;
  const metadata = goal ?? (notifications.isSuccess && !sourceChecking ? redactedGoal : undefined);
  const targetAmount = parseAmount(goal?.originalBalance ?? goal?.targetAmount);
  const retry = () => {
    if (notifications.isError) void notifications.refetch({ cancelRefetch: false });
    else if (ordinaryUnavailable) void ordinary.refetch({ cancelRefetch: false });
    else void goalRead.refetch({ cancelRefetch: false });
  };

  if (!goal || goal.progressAvailability !== "available" || isGoalProgressHidden(goal) || targetAmount <= 0) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) dismiss(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{checking ? "Checking goal progress" : "Goal progress unavailable"}</DialogTitle>
            <DialogDescription>
              {checking ? "Checking whether goal progress is available." : "Current goal progress could not be verified."}
            </DialogDescription>
          </DialogHeader>
          {metadata && (
            <div className="space-y-1 text-sm">
              <p className="font-medium">{metadata.name}</p>
              {metadata.type !== "pay_down" && metadata.targetAmount != null && (
                <p>Target: {formatCurrency(metadata.targetAmount as `${number}`, metadata.currency)}</p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={dismiss}>Not now</Button>
            <Button type="button" disabled={checking} onClick={retry}>
              Try again
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const currentAmount = parseAmount(goal.currentAmount);
  const progressAmount = goal.type === "pay_down"
    ? Math.max(0, targetAmount - currentAmount)
    : Math.min(targetAmount, currentAmount);
  const isCompleted = milestone >= 100 || activeNotification.type === NOTIFICATION_TYPES.GOAL_ACHIEVED;

  function acknowledge() {
    dismiss();
    if (activeNotification) markAsRead.mutate(activeNotification.id);
  }

  return (
    <MilestoneModal
      open={true}
      onClose={acknowledge}
      onDismiss={dismiss}
      goalName={goal.name}
      currency={goal.currency}
      milestone={milestone}
      currentAmount={progressAmount}
      targetAmount={targetAmount}
      color={goal.color}
      isCompleted={isCompleted}
    />
  );
}
