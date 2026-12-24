import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

export interface GoalDependentReadState {
  status: "ready" | "checking" | "unavailable";
  retry: () => void;
  showRetainedRows?: boolean;
}

export function goalDependentReadState(
  query: {
    isPending: boolean;
    isSuccess: boolean;
    fetchStatus: "idle" | "fetching" | "paused";
    refetch: () => Promise<unknown>;
  },
  rows: unknown,
): GoalDependentReadState {
  // A pending or failed refresh can leave the old rows in the query cache.
  const checking = query.isPending || query.fetchStatus !== "idle";
  const status = checking ? "checking" : query.isSuccess && Array.isArray(rows) ? "ready" : "unavailable";
  return { status, retry: () => { void query.refetch(); } };
}

export function GoalDependentRead({
  label,
  read,
  children,
}: {
  label: string;
  read: GoalDependentReadState;
  children?: ReactNode;
}) {
  return (
    <>
      {read.status === "checking" && (
        <p role="status" className="text-sm text-muted-foreground">Checking {label}…</p>
      )}
      {read.status === "unavailable" && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-muted-foreground">Unable to verify {label}.</p>
          <Button type="button" variant="outline" size="sm" onClick={read.retry}>Try again</Button>
        </div>
      )}
      {(read.status === "ready" || read.showRetainedRows) && children}
    </>
  );
}
