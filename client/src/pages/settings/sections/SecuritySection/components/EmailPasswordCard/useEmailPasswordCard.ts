/** Security status and credential mutations for the card. */
import { useState, useSyncExternalStore } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  useSecurityStatus,
  useChangeEmail,
  useResendVerification,
  useCancelEmailChange,
  type SecurityStatus,
} from "@/hooks/useSecurity";
import { useChangePassword, calculatePasswordStrength } from "@/hooks/use-settings";

const securityStatusKey = ["security-status"] as const;
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const readOnline = () => onlineManager.isOnline();

function hasEmailStatus(security: SecurityStatus | undefined): security is SecurityStatus {
  return typeof security?.email === "string" && security.email.trim().length > 0 &&
    typeof security.emailVerified === "boolean" &&
    (security.pendingEmail === null || typeof security.pendingEmail === "string");
}

export function useEmailPasswordCard() {
  const queryClient = useQueryClient();
  const online = useSyncExternalStore(subscribeOnline, readOnline, readOnline);
  const { data: security, fetchStatus, isSuccess, refetch } = useSecurityStatus();
  const readPaused = !online || fetchStatus === "paused";
  // A resumed or background refetch can expose a cached success until it settles.
  const trustedStatus = online && isSuccess && fetchStatus === "idle" ? security : undefined;
  const emailStatus = hasEmailStatus(trustedStatus) ? trustedStatus : undefined;
  const hasPassword = typeof trustedStatus?.hasPassword === "boolean" ? trustedStatus.hasPassword : undefined;

  const readCurrentStatus = () => {
    // Check connectivity and cache state again before admitting a click from an old render.
    if (!readOnline()) return undefined;
    const latest = queryClient.getQueryState<SecurityStatus>(securityStatusKey);
    return latest?.status === "success" && latest.fetchStatus === "idle" ? latest.data : undefined;
  };

  const changeEmail = useChangeEmail();
  const resendVerification = useResendVerification();
  const cancelEmailChange = useCancelEmailChange();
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
    canUseEmailActions: () => hasEmailStatus(readCurrentStatus()),
    canChangeEmail: () => {
      const latest = readCurrentStatus();
      return hasEmailStatus(latest) && latest.hasPassword === true;
    },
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
