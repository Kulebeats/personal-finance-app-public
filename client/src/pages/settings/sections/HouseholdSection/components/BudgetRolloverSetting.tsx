import { useEffect, useRef, useSyncExternalStore } from "react";
import { toastActionError } from "@/lib/actionErrorToast";
import { useIsMutating, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { HouseholdRosterRetry } from "@/components/HouseholdRosterRetry";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiCall, type ApiError } from "@/lib/api";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import {
  useHouseholdMembers,
  useProfile,
  type HouseholdMember,
  type HouseholdPreferences,
  type UserProfile,
} from "@/hooks/use-settings";
import { budgetKeys } from "@/hooks/useBudgets";
import { householdPreferencesKey } from "@/hooks/useHouseholdPreferences";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity, useHouseholdActionMutation } from "@/hooks/household-action-online";

const subscribeOnline = (notify: () => void) => subscribeHouseholdConnectivity(notify);
const profileKey = ["profile"] as const;
const rosterKey = ["householdMembers"] as const;
const rolloverMutationKey = ["budgetRollover"] as const;

function readRollover(preferences: unknown): boolean | undefined {
  if (preferences === null) return false;
  if (!preferences || typeof preferences !== "object" || !("autoRolloverBudget" in preferences)) return undefined;
  const value = preferences.autoRolloverBudget;
  return value === null ? false : typeof value === "boolean" ? value : undefined;
}

function authorityRefused(error: (Error & { status?: number; authorityWithheld?: boolean }) | null | undefined) {
  return error?.authorityWithheld === true || error?.status === 401 || error?.status === 403 || error?.status === 404;
}

function belongsToHousehold(preferences: HouseholdPreferences | null | undefined, operation: OperationLifetime | null) {
  const household = operation?.expectations?.household;
  return !household || !preferences?.householdId || preferences.householdId === household;
}

type PreferencesEnvelope = { success?: boolean; data?: { preferences?: HouseholdPreferences | null } };

async function fetchRolloverPreferences() {
  const operation = captureOperationLifetime();
  const result = await apiCall<PreferencesEnvelope>("/settings/preferences");
  const preferences = result?.data?.preferences;
  if (result?.success !== true || preferences === undefined || readRollover(preferences) === undefined ||
    !belongsToHousehold(preferences, operation)) throw new Error("Invalid budget rollover preference.");
  return preferences;
}

function readEditor(client: QueryClient, operation: OperationLifetime | null) {
  const profile = client.getQueryState<UserProfile, ApiError>(profileKey);
  const roster = client.getQueryState<HouseholdMember[], ApiError>(rosterKey);
  const actor = profile?.data?.id;
  if (!actor || authorityRefused(profile?.error) || authorityRefused(roster?.error)) return;
  if (operation?.expectations && operation.expectations.subject !== actor) return;
  const member = roster?.data?.find(row => row.userId === actor);
  if (member?.role === "owner" || member?.role === "admin") return member;
}

function captureSave(client: QueryClient, next: boolean) {
  const operation = captureOperationLifetime();
  const editor = readEditor(client, operation);
  const initial = client.getQueryState<HouseholdPreferences | null>(householdPreferencesKey);
  if (!editor || initial?.status !== "success" || initial.fetchStatus !== "idle" || initial.isInvalidated) return;
  const known = readRollover(initial.data);
  if (known === undefined || known === next) return;
  if (!belongsToHousehold(initial.data, operation)) return;

  const hasEditor = () => {
    const current = readEditor(client, operation);
    return current !== undefined && current.userId === editor.userId && current.role === editor.role && current.joinedAt === editor.joinedAt;
  };
  let editorLost = false;
  let preferenceChanged = false;
  let retired = false;
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if ((event.type !== "updated" && event.type !== "removed") || event.query.queryKey.length !== 1) return;
    const key = event.query.queryKey[0];
    if (key === profileKey[0] || key === rosterKey[0]) editorLost ||= !hasEditor();
    if (key === householdPreferencesKey[0]) {
      const current = client.getQueryState(householdPreferencesKey);
      preferenceChanged ||= current?.status !== "success" || current.data !== initial.data;
    }
  });
  const mayConfirm = () => !editorLost && hasEditor();
  return {
    next, operation, mayConfirm, sent: false,
    assertCurrent() {
      const current = client.getQueryState(householdPreferencesKey);
      if (retired || preferenceChanged || !mayConfirm() || current?.status !== "success" || current.fetchStatus !== "idle" ||
        current.isInvalidated || current.data !== initial.data) throw new Error("Budget rollover changed while waiting to save.");
    },
    retire() { retired = true; },
    dispose: unsubscribe,
  };
}

type RolloverSave = NonNullable<ReturnType<typeof captureSave>>;
type BeforeSend = NonNullable<Parameters<typeof apiCall>[5]>;

async function saveRollover(autoRolloverBudget: boolean, operation: OperationLifetime | null, beforeSend?: BeforeSend) {
  const result = await apiCall<PreferencesEnvelope>(
    "/settings/preferences",
    { method: "PUT", body: JSON.stringify({ autoRolloverBudget }) },
    true, false, operation, beforeSend,
  );
  const confirmed = result?.data?.preferences;
  const household = operation?.expectations?.household;
  if (result?.success !== true || !confirmed || confirmed.autoRolloverBudget !== autoRolloverBudget ||
    (household && confirmed.householdId !== household)) throw new Error("Budget rollover acknowledgement was invalid.");
  return confirmed;
}

// PUT /api/settings/preferences: household policy (owner and admin write).
export function updateAutoRolloverBudget(autoRolloverBudget: boolean): Promise<HouseholdPreferences> {
  return saveRollover(autoRolloverBudget, captureOperationLifetime());
}

/** NEW-16: the household switch the budget rollover projection reads. */
export function BudgetRolloverSetting() {
  const queryClient = useQueryClient();
  const isOnline = useSyncExternalStore(subscribeOnline, isHouseholdActionOnline, isHouseholdActionOnline);
  const active = useRef<RolloverSave | null>(null);
  const saving = useIsMutating({ mutationKey: rolloverMutationKey, exact: true }) > 0;
  useEffect(() => () => active.current?.retire(), []);
  const { data: preferences, isSuccess, isError, fetchStatus, refetch } = useQuery({
    queryKey: householdPreferencesKey,
    queryFn: fetchRolloverPreferences,
  });
  const {
    data: members, isError: rosterError, isFetching: rosterFetching, refetch: retryRoster,
  } = useHouseholdMembers();
  const { data: profile, error: profileError } = useProfile();
  const rosterUnavailable = rosterError && members === undefined;
  const role = authorityRefused(profileError) ? undefined : members?.find((m) => m.userId === profile?.id)?.role;
  const canEdit = role === "owner" || role === "admin";
  const rollover = belongsToHousehold(preferences, captureOperationLifetime()) ? readRollover(preferences) : undefined;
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
  } else if (saving) {
    preferenceStatus = "Saving budget rollover.";
  }

  const refreshBudgetProjections = () => {
    void queryClient.invalidateQueries({ queryKey: budgetKeys.all });
  };
  const recheckPreferences = () => {
    // Withdraw the previous confirmation for every reader and start a new GET for active observers.
    void queryClient.resetQueries({ queryKey: householdPreferencesKey, exact: true });
    refreshBudgetProjections();
  };
  const mutation = useHouseholdActionMutation({
    mutationKey: rolloverMutationKey,
    meta: { suppressErrorToast: true },
    mutationFn: (intent: RolloverSave, admission) => {
      intent.assertCurrent();
      return saveRollover(intent.next, intent.operation, phase => {
        if (phase === "refused") intent.sent = false;
        admission.assertBeforeSend();
        intent.assertCurrent();
        if (phase === "send") intent.sent = true;
      });
    },
    onSuccess: async (updated, intent) => {
      if (captureOperationLifetime() !== intent.operation) return;
      await queryClient.cancelQueries({ queryKey: householdPreferencesKey, exact: true });
      if (captureOperationLifetime() !== intent.operation) return;
      const current = queryClient.getQueryState<HouseholdPreferences | null>(householdPreferencesKey);
      if (!intent.mayConfirm() || current?.status !== "success" || !belongsToHousehold(current.data, intent.operation)) {
        recheckPreferences();
        return;
      }
      queryClient.setQueryData<HouseholdPreferences | null>(householdPreferencesKey, previous =>
        previous ? { ...previous, autoRolloverBudget: updated.autoRolloverBudget } : updated,
      );
      refreshBudgetProjections();
      toast.success(updated.autoRolloverBudget ? "Budget rollover turned on" : "Budget rollover turned off");
    },
    onError: (error, intent) => {
      if (captureOperationLifetime() !== intent.operation) return;
      if (intent.sent) recheckPreferences();
      const message = intent.sent ? "The budget rollover change could not be confirmed." : "Failed to update budget rollover";
      toastActionError(message, error, "Check the setting and try again.");
    },
  });

  const handleToggle = async (next: boolean) => {
    if (!canEdit || !isHouseholdActionOnline() || active.current ||
      queryClient.isMutating({ mutationKey: rolloverMutationKey, exact: true }) > 0) return;
    const intent = captureSave(queryClient, next);
    if (!intent) return;
    active.current = intent;
    try {
      await mutation.mutateAsync(intent);
    } catch {
      // The mutation reports the failure and withdraws unconfirmed data.
    } finally {
      intent.dispose();
      active.current = null;
    }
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
              disabled={!isOnline || fetchStatus !== "idle" || saving}
              onClick={() => { if (isHouseholdActionOnline()) void refetch({ cancelRefetch: false }); }}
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
          disabled={!canEdit || saving}
          onCheckedChange={handleToggle}
          aria-describedby="auto-rollover-budget-help"
        />
      ) : preferenceKnown && <span className="text-sm font-medium">{rollover ? "On" : "Off"}</span>}
    </div>
  );
}
