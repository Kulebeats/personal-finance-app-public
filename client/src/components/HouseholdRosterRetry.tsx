import type { RefetchOptions } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";

interface HouseholdRosterRetryProps {
  onRetry: (options: RefetchOptions) => Promise<unknown>;
  isRetrying: boolean;
}

export function HouseholdRosterRetry({ onRetry, isRetrying }: HouseholdRosterRetryProps) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
      <span role="status">Household members could not be loaded.</span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0"
        aria-label="Retry loading household members"
        disabled={isRetrying}
        onClick={() => { void onRetry({ cancelRefetch: false }); }}
      >
        Retry
      </Button>
    </div>
  );
}
