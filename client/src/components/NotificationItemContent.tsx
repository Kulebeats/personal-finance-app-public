import { ExternalLink, Circle } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { cn } from "@/lib/utils";
import type { Notification } from "@/hooks/useNotifications";

/**
 * NotificationItemContent - Extracted from NotificationBell (Rule 2 LOC)
 * The inside of one notification menu item.
 */
interface NotificationItemContentProps {
  notification: Notification;
  isMarkingRead: boolean;
}

export function NotificationItemContent({
  notification,
  isMarkingRead,
}: NotificationItemContentProps) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="flex-1 min-w-0 flex items-start gap-2">
        {!notification.isRead && (
          <Circle
            className="h-2 w-2 mt-1.5 fill-blue-500 text-blue-500 shrink-0"
            aria-label="Unread"
          />
        )}
        <div className="flex-1 min-w-0">
          <p
            className={cn(
              "text-sm truncate",
              !notification.isRead && "font-semibold"
            )}
          >
            {notification.title}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 line-clamp-2">
            {notification.body}
          </p>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">
            {formatDistanceToNow(
              new Date(notification.createdAt),
              {
                addSuffix: true,
              }
            )}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {isMarkingRead && (
          <>
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" aria-hidden="true" />
            <span className="sr-only">Marking as read</span>
          </>
        )}
        {notification.actionUrl && (
          <ExternalLink className="h-4 w-4 text-gray-400" aria-hidden="true" />
        )}
      </div>
    </div>
  );
}
