import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { HttpError } from "@/lib/queryClient";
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
const notificationKey = ["notifications", notificationOptions] as const;

function isAccessRefusal(error: unknown) {
  const status = (error as HttpError | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

// A list error can be replaced by another error before the popup renders.
// Record authority changes as requests settle, independent of render timing.
function useNoticeAuthority() {
  const client = useQueryClient();
  const [authority, setAuthority] = useState({ ready: false, revision: 0 });

  useEffect(() => {
    const cache = client.getQueryCache();
    const entry = cache.find({ queryKey: notificationKey, exact: true });
    const confirm = () => setAuthority((current) => current.ready ? current : { ...current, ready: true });
    const withdraw = () => setAuthority((current) => current.ready
      ? { ready: false, revision: current.revision + 1 }
      : current);

    if (entry?.state.status === "success" && Array.isArray(entry.state.data)) confirm();
    return cache.subscribe((event) => {
      if (event.type !== "updated" || event.query !== entry) return;
      if (event.action.type === "error" && isAccessRefusal(event.action.error)) withdraw();
      if (event.action.type === "success" && !event.action.manual) {
        if (Array.isArray(event.action.data)) confirm();
        else withdraw();
      }
    });
  }, [client]);

  return authority;
}

export function GoalMilestoneModal() {
  const notifications = useNotifications(notificationOptions);
  const authority = useNoticeAuthority();
  const markAsRead = useMarkAsRead();
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const notices = Array.isArray(notifications.data) ? notifications.data : [];
  const activeNotification = notices.find((notice) =>
    !notice.isRead && !dismissedIds.has(notice.id) && !!extractMilestone(notice) && !!extractGoalId(notice)
  );
  const goalId = activeNotification ? extractGoalId(activeNotification) : null;
  const milestone = activeNotification ? extractMilestone(activeNotification) : null;
  // Observe the ordinary key even if its Goals screen is closed. An invalidated
  // cached success cannot veto the milestone's independent read.
  const ordinary = useGoal(goalId ?? "", { observeOnly: true });
  const ordinaryGoal = ordinary.data;
  const ordinaryRedacted = ordinaryGoal && ordinaryGoal.id === goalId &&
    !(ordinary.isSuccess && ordinary.isInvalidated) &&
    (ordinaryGoal.progressAvailability !== "available" || isGoalProgressHidden(ordinaryGoal));
  const canVerify = authority.ready && !isAccessRefusal(notifications.error) &&
    !ordinary.isAccessDenied && !ordinaryRedacted;
  const goalRead = useGoal(goalId ?? "", activeNotification ? {
    milestoneNoticeId: activeNotification.id,
    noticeRevision: authority.revision,
    ordinaryRevision: ordinary.authorityRevision,
    enabled: canVerify,
  } : undefined);

  if (!activeNotification || milestone === null) return null;

  // B8 attaches this marker to reads superseded by a confirmed write.
  const awaitingWriteReadback = "needsPostWriteRefresh" in goalRead && goalRead.needsPostWriteRefresh === true;
  const goal = goalRead.data;
  if (!canVerify || goalRead.isAccessDenied || awaitingWriteReadback || !goal ||
      goal.id !== goalId || goal.progressAvailability !== "available" || isGoalProgressHidden(goal)) {
    return null;
  }

  const targetAmount = parseAmount(goal.originalBalance ?? goal.targetAmount);
  if (targetAmount <= 0) return null;

  const currentAmount = parseAmount(goal.currentAmount);
  const progressAmount = goal.type === "pay_down"
    ? Math.max(0, targetAmount - currentAmount)
    : Math.min(targetAmount, currentAmount);
  const isCompleted = milestone >= 100 || activeNotification.type === NOTIFICATION_TYPES.GOAL_ACHIEVED;

  const notificationId = activeNotification.id;
  const dismiss = () => setDismissedIds((current) => new Set([...current, notificationId]));
  const acknowledge = () => {
    dismiss();
    markAsRead.mutate(notificationId);
  };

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
