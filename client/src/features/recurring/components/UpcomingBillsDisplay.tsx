import { cn } from "@/lib/utils";
import type { UpcomingBillsStatus } from "../hooks/useRecurringPageData";

type ConfirmedUpcomingStatus = "ready" | "last-saved";

export function hasConfirmedUpcomingBills(status: UpcomingBillsStatus): status is ConfirmedUpcomingStatus {
  return status === "ready" || status === "last-saved";
}

export function UpcomingBillsOfflineNotice({ className }: { className?: string }) {
  return (
    <p role="status" className={cn("text-sm text-muted-foreground", className)}>
      Offline. Showing last saved upcoming bills.
    </p>
  );
}

export function UpcomingBillDate({ date, className }: { date: string; className?: string }) {
  // The due date is already a household calendar day. Format it without a device-zone shift.
  const day = date.slice(0, 10);
  const due = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(due.getTime())) return null;

  return (
    <time
      dateTime={day}
      className={cn(
        "flex h-10 w-10 shrink-0 flex-col items-center justify-center rounded border border-border text-xs font-bold",
        className,
      )}
    >
      <span className="text-chart-expense uppercase text-[9px]">
        {due.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })}
      </span>{" "}
      <span className="text-lg leading-none">{due.getUTCDate()}</span>
    </time>
  );
}

const upcomingStatusText = {
  loading: "Loading upcoming bills…",
  offline: "Connect to the internet to load upcoming bills.",
  error: "Upcoming bills could not be loaded.",
};

export function UpcomingBillsFeedback({
  status,
  onRetry,
}: {
  status: Exclude<UpcomingBillsStatus, ConfirmedUpcomingStatus>;
  onRetry?: () => void;
}) {
  return (
    <div className="space-y-2 p-4 text-center text-sm text-muted-foreground">
      <p role="status">{upcomingStatusText[status]}</p>
      {status === "error" && onRetry && (
        <button type="button" className="text-primary underline" onClick={onRetry}>
          Retry loading upcoming bills
        </button>
      )}
    </div>
  );
}
