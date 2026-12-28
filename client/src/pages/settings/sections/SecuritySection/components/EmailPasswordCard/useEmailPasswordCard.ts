/** Security status and credential mutations for the card. */
import { useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  useSecurityStatus,
  useChangeEmail,
  useResendVerification,
  useCancelEmailChange,
  EmailStatusChangedError,
  type EmailActionConsent,
  type SecurityStatus,
} from "@/hooks/useSecurity";
import { useChangePassword, calculatePasswordStrength } from "@/hooks/use-settings";
import { captureOperationLifetime } from "@/lib/operation-lifetime";

const securityStatusKey = ["security-status"] as const;
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const readOnline = () => onlineManager.isOnline();

function hasEmailStatus(security: SecurityStatus | undefined): security is SecurityStatus {
  return typeof security?.email === "string" && security.email.trim().length > 0 &&
    typeof security.emailVerified === "boolean" &&
    (security.pendingEmail === null || typeof security.pendingEmail === "string");
}

function emailIdentity(security: SecurityStatus) {
  return JSON.stringify([security.email, security.pendingEmail, security.emailVerified]);
}

export function useEmailPasswordCard() {
  const queryClient = useQueryClient();
  const operation = captureOperationLifetime();
  const online = useSyncExternalStore(subscribeOnline, readOnline, readOnline);
  const { data: security, fetchStatus, isSuccess, refetch } = useSecurityStatus();
  const readPaused = !online || fetchStatus === "paused";
  // A resumed or background refetch can expose a cached success until it settles.
  const trustedStatus = online && isSuccess && fetchStatus === "idle" ? security : undefined;
  const emailStatus = hasEmailStatus(trustedStatus) ? trustedStatus : undefined;
  const displayedEmail = hasEmailStatus(security) ? emailIdentity(security) : undefined;
  const hasPassword = typeof trustedStatus?.hasPassword === "boolean" ? trustedStatus.hasPassword : undefined;

  const readCurrentStatus = () => {
    // Check connectivity and cache state again before admitting a click from an old render.
    if (!readOnline()) return undefined;
    const latest = queryClient.getQueryState<SecurityStatus>(securityStatusKey);
    return latest?.status === "success" && latest.fetchStatus === "idle" ? latest.data : undefined;
  };

  const matchesDisplayedEmail = (status: SecurityStatus | undefined, needsPassword: boolean) =>
    emailStatus !== undefined && hasEmailStatus(status) && emailIdentity(status) === displayedEmail &&
    (!needsPassword || (emailStatus.hasPassword === true && status.hasPassword === true));
  const canSubmitEmailAction = (needsPassword: boolean) =>
    operation === captureOperationLifetime() && operation?.active !== false &&
    matchesDisplayedEmail(readCurrentStatus(), needsPassword);

  function submitEmailAction(send: (consent: EmailActionConsent) => Promise<unknown>, needsPassword = false) {
    if (!canSubmitEmailAction(needsPassword)) return;
    const cache = queryClient.getQueryCache();
    const statusQuery = cache.find({ queryKey: securityStatusKey, exact: true });
    let retired = false;
    const unsubscribeStatus = cache.subscribe(event => {
      if (event.query !== statusQuery) return;
      const state = queryClient.getQueryState<SecurityStatus>(securityStatusKey);
      if (event.type === "removed" || state?.status !== "success" || !matchesDisplayedEmail(state.data, needsPassword)) {
        retired = true;
      }
    });
    const unsubscribeOnline = onlineManager.subscribe(online => { if (!online) retired = true; });
    const assertCurrent = () => {
      if (retired || !canSubmitEmailAction(needsPassword)) throw new EmailStatusChangedError();
    };

    void (async () => {
      try {
        await send({ operation, assertCurrent });
      } catch {
        // The mutation reports the refusal.
      } finally {
        unsubscribeStatus();
        unsubscribeOnline();
      }
    })();
  }

  const changeEmail = useChangeEmail(true);
  const resendVerification = useResendVerification(true);
  const cancelEmailChange = useCancelEmailChange(true);
  const changePassword = useChangePassword();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordErrors, setPasswordErrors] = useState<string[]>([]);

  const passwordStrength = calculatePasswordStrength(newPassword);

  const handlePasswordChange = () => {
    if (hasPassword !== true || readCurrentStatus()?.hasPassword !== true) return;

    const errors: string[] = [];
    if (!currentPassword) errors.push("Current password is required");
    if (newPassword.length < 8)
      errors.push("Password must be at least 8 characters");
    if (!/[A-Z]/.test(newPassword))
      errors.push("Password must contain uppercase letter");
    if (!/[a-z]/.test(newPassword))
      errors.push("Password must contain lowercase letter");
    if (!/[0-9]/.test(newPassword))
      errors.push("Password must contain a number");
    if (newPassword !== confirmPassword) errors.push("Passwords do not match");

    setPasswordErrors(errors);

    if (errors.length === 0) {
      changePassword.mutate(
        { currentPassword, newPassword, confirmPassword },
        {
          onSuccess: () => {
            setCurrentPassword("");
            setNewPassword("");
            setConfirmPassword("");
            setPasswordErrors([]);
          },
        }
      );
    }
  };

  return {
    emailStatus,
    hasPassword,
    emailReadPaused: readPaused,
    emailReadFetching: fetchStatus === "fetching",
    keepEmailDraft: online && isSuccess && fetchStatus === "fetching",
    displayedEmail,
    canChangeEmail: () => canSubmitEmailAction(true),
    submitEmailAction,
    retryEmailRead: () => { void refetch({ cancelRefetch: false }); },
    changeEmail,
    resendVerification,
    cancelEmailChange,
    changePassword,
    currentPassword,
    setCurrentPassword,
    newPassword,
    setNewPassword,
    confirmPassword,
    setConfirmPassword,
    showCurrentPassword,
    setShowCurrentPassword,
    showNewPassword,
    setShowNewPassword,
    showConfirmPassword,
    setShowConfirmPassword,
    passwordErrors,
    setPasswordErrors,
    passwordStrength,
    handlePasswordChange,
  };
}

export type EmailPasswordCardState = ReturnType<typeof useEmailPasswordCard>;
