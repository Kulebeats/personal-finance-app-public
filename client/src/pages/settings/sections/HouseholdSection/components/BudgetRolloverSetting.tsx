import { useSyncExternalStore } from "react";
import { toastActionError } from "@/lib/actionErrorToast";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { HouseholdRosterRetry } from "@/components/HouseholdRosterRetry";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiCall } from "@/lib/api";
import {
  useHouseholdMembers,
  useProfile,
  type HouseholdPreferences,
} from "@/hooks/use-settings";
import { fetchHouseholdPreferences, householdPreferencesKey } from "@/hooks/useHouseholdPreferences";

const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const readOnline = () => onlineManager.isOnline();

function readRollover(preferences: unknown): boolean | undefined {
  if (preferences === null) return false;
  if (!preferences || typeof preferences !== "object" || !("autoRolloverBudget" in preferences)) return undefined;
  const value = preferences.autoRolloverBudget;
  return value === null ? false : typeof value === "boolean" ? value : undefined;
}

async function fetchRolloverPreferences() {
  const preferences = await fetchHouseholdPreferences();
  if (readRollover(preferences) === undefined) throw new Error("Invalid budget rollover preference.");
  return preferences;
}

// V7 response envelope (server/core/http success()).
interface Envelope<T> {
  success: boolean;
  data: T;
}

// PUT /api/settings/preferences: household policy (owner and admin write).
export async function updateAutoRolloverBudget(
  autoRolloverBudget: boolean,
): Promise<HouseholdPreferences> {
  const result = await apiCall<Envelope<{ preferences: HouseholdPreferences }>>(
    "/settings/preferences",
    { method: "PUT", body: JSON.stringify({ autoRolloverBudget }) },
  );
  return result.data.preferences;
}

/** NEW-16: the household switch the budget rollover projection reads. */
export function BudgetRolloverSetting() {
  const queryClient = useQueryClient();
  const isOnline = useSyncExternalStore(subscribeOnline, readOnline, readOnline);
  const { data: preferences, isSuccess, isError, fetchStatus, refetch } = useQuery({
    queryKey: householdPreferencesKey,
    queryFn: fetchRolloverPreferences,
  });
  const {
    data: members, isError: rosterError, isFetching: rosterFetching, refetch: retryRoster,
  } = useHouseholdMembers();
  const { data: profile } = useProfile();
  const rosterUnavailable = rosterError && members === undefined;
  const role = members?.find((m) => m.userId === profile?.id)?.role;
  const canEdit = role === "owner" || role === "admin";
  const rollover = readRollover(preferences);
  const preferenceKnown = isSuccess && fetchStatus === "idle" && rollover !== undefined;
  const preferenceFailed = isError || (isSuccess && rollover === undefined);
  const showSwitch = preferenceKnown && isOnline && !rosterUnavailable;

  let preferenceStatus: string | undefined;
  if (fetchStatus === "paused") {
    preferenceStatus = "Waiting for a connection to load budget rollover.";
  } else if (fetchStatus === "fetching" || (!preferenceKnown && !preferenceFailed)) {
    preferenceStatus = "Loading budget rollover.";
  } else if (!isOnline && preferenceFailed) {
    preferenceStatus = "You're offline. Reconnect to retry loading budget rollover.";
  } else if (!isOnline && canEdit) {
    preferenceStatus = "You're offline. Reconnect to change budget rollover.";
  }

  const mutation = useMutation({
    mutationFn: updateAutoRolloverBudget,
    onSuccess: (updated) => {
      queryClient.setQueryData(householdPreferencesKey, updated);
      queryClient.invalidateQueries({ queryKey: ["budgets"] });
      toast.success(
        updated.autoRolloverBudget
          ? "Budget rollover turned on"
          : "Budget rollover turned off",
      );
    },
    onError: (error: Error) => {
      toastActionError("Failed to update budget rollover", error);
    },
  });

  const handleToggle = (next: boolean) => {
    if (!canEdit || !onlineManager.isOnline() || mutation.isPending) return;
    const current = queryClient.getQueryState(householdPreferencesKey);
    if (current?.status !== "success" || current.fetchStatus !== "idle" || current.isInvalidated) return;
    const knownRollover = readRollover(current.data);
    if (knownRollover !== undefined && next !== knownRollover) mutation.mutate(next);
  };

  return (
    <div className="mt-6 flex max-w-md items-start justify-between gap-4 border-t border-border pt-6">
      <div className="space-y-1">
        <Label htmlFor={showSwitch ? "auto-rollover-budget" : undefined}>Roll over unspent budget</Label>
        <p id="auto-rollover-budget-help" className="text-xs text-muted-foreground">
          Budgets with rollover turned on carry their unspent amount into the
          next month.
          {!rosterUnavailable && !canEdit && " Only owners and admins can change this."}
        </p>
        {rosterError && <HouseholdRosterRetry onRetry={retryRoster} isRetrying={rosterFetching} />}
        {preferenceStatus && <p role="status" className="text-xs text-muted-foreground">{preferenceStatus}</p>}
        {preferenceFailed && (
          <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-destructive">
            <p role="alert">Budget rollover could not be loaded.</p>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0"
              disabled={!isOnline || fetchStatus !== "idle"}
              onClick={() => { if (onlineManager.isOnline()) void refetch({ cancelRefetch: false }); }}
            >
              Retry loading budget rollover
            </Button>
          </div>
        )}
      </div>
      {showSwitch ? (
        <Switch
          id="auto-rollover-budget"
          checked={rollover}
          disabled={!canEdit || mutation.isPending}
          onCheckedChange={handleToggle}
          aria-describedby="auto-rollover-budget-help"
        />
      ) : preferenceKnown && <span className="text-sm font-medium">{rollover ? "On" : "Off"}</span>}
    </div>
  );
}
