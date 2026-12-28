import React, { useCallback, useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { MFA_STATUS_QUERY_KEY } from "@/hooks/useMfaManagement";
import { useMfaStatus, type MfaStatus } from "@/hooks/useSecurity";
import { MfaActionDialog, useMfaOnline, type MfaAction } from "./MfaActionDialog";
import { daysLeftLabel, formatMfaDeadline } from "@/components/session/mfaDeadline";

function isActionEligible(status: MfaStatus | undefined, action: MfaAction): boolean {
  if (action === "enable") return status?.mfaEnabled === false;
  if (status?.mfaEnabled !== true) return false;
  // Older status responses omit canDisable. Honor an explicit permission when present.
  return action === "regenerate" || status.canDisable === undefined || status.canDisable === true;
}

/** Security settings panel for email-code two-step verification. */
export function MfaCard() {
  const { data: status, isSuccess, isPending, isError, errorUpdateCount, fetchStatus, refetch } = useMfaStatus();
  const queryClient = useQueryClient();
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
  const readInvalidation = useCallback(() => queryClient.getQueryState(MFA_STATUS_QUERY_KEY)?.isInvalidated === true, [queryClient]);
  const isInvalidated = useSyncExternalStore(subscribe, readInvalidation, readInvalidation);
  const [action, setAction] = useState<MfaAction | null>(null);
  const isOnline = useMfaOnline();
  const isPaused = fetchStatus === "paused";
  const hasStatus = typeof status?.mfaEnabled === "boolean";
  const confirmedStatus = isSuccess && !isInvalidated && fetchStatus === "idle" && hasStatus ? status : undefined;
  const statusFailed = isError || (isPending && errorUpdateCount > 0) || (isSuccess && !hasStatus);
  const isOn = confirmedStatus?.mfaEnabled === true;
  const policy = confirmedStatus?.policy;
  const deadline = !isOn && (policy?.state === "grace" || policy?.state === "enrolment_required") ? policy : null;
  const canRunAction = (nextAction: MfaAction) => {
    // An invalidation can reach the cache before the form has rendered its disabled controls.
    const current = queryClient.getQueryState<MfaStatus>(MFA_STATUS_QUERY_KEY);
    return current?.status === "success" && !current.isInvalidated && current.fetchStatus === "idle"
      && isActionEligible(current.data, nextAction);
  };
  const openAction = (nextAction: MfaAction) => {
    if (onlineManager.isOnline() && canRunAction(nextAction)) setAction(nextAction);
  };
  const unverifiedCopy = statusFailed ? "Two-step verification status could not be verified. Close this dialog to retry from settings."
    : "Waiting for current two-step verification settings.";
  const blockedReason = !confirmedStatus ? unverifiedCopy
    : action && !isActionEligible(confirmedStatus, action) ? "This action is no longer available. Check your two-step verification settings."
    : undefined;

  return (
    <SettingsCard
      title="Two-step verification"
      description="Ask for a code from your email as well as your password when you sign in"
    >
      {(isPaused || !isOnline) && (
        <p role="status" className="text-sm text-muted-foreground">
          {isPaused ? "Waiting for a connection to load two-step verification settings."
            : "You're offline. Reconnect to change two-step verification settings."}
        </p>
      )}
      {statusFailed ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">We couldn't load your two-step verification settings.</p>
          <Button type="button" size="sm" variant="outline" disabled={!isOnline || fetchStatus !== "idle"}
            onClick={() => { void refetch({ cancelRefetch: false }); }}>
            Retry loading two-step verification
          </Button>
        </div>
      ) : confirmedStatus ? (
        <div className="space-y-4">
          <div className="flex items-center gap-3 rounded-lg bg-muted/50 p-3">
            {isOn ? (
              <ShieldCheck className="h-5 w-5 text-green-600" aria-hidden="true" />
            ) : (
              <ShieldOff className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            )}
            <div className="flex-1">
              <p className="font-medium">Email code</p>
              {isOn && (
                <p className="text-sm text-muted-foreground">
                  {confirmedStatus.backupCodesRemaining} backup code{confirmedStatus.backupCodesRemaining === 1 ? "" : "s"} left
                </p>
              )}
            </div>
            <Badge variant={isOn ? "default" : "secondary"}>{isOn ? "On" : "Off"}</Badge>
          </div>
          {deadline && (
            <p className="text-sm text-muted-foreground">
              Two-step verification will be required from {formatMfaDeadline(deadline.graceEndsAt)} ({daysLeftLabel(deadline.daysRemaining)}).
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {isOn ? (
              <>
                <Button variant="outline" disabled={!isOnline} onClick={() => openAction("regenerate")}>
                  Create new backup codes
                </Button>
                {!isActionEligible(confirmedStatus, "disable") ? (
                  <p className="text-sm text-muted-foreground self-center">
                    Two-step verification is required for every member, so it can't be turned off.
                  </p>
                ) : (
                  <Button variant="outline" className="text-destructive" disabled={!isOnline} onClick={() => openAction("disable")}>
                    Turn off
                  </Button>
                )}
              </>
            ) : (
              <Button disabled={!isOnline} onClick={() => openAction("enable")}>Turn on two-step verification</Button>
            )}
          </div>
        </div>
      ) : isOnline && !isPaused && (
        <p role="status" className="text-sm text-muted-foreground">Checking your two-step verification settings.</p>
      )}
      {/* Status reads only replace the summary. The dialog keeps its one-time codes until closed. */}
      {action && (
        <MfaActionDialog key={action} action={action} onClose={() => setAction(null)}
          settingsAccess={{ blockedReason, canRun: canRunAction }} />
      )}
    </SettingsCard>
  );
}
