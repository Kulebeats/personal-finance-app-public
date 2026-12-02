/**
 * State, mutations and handlers for EmailPasswordCard, moved verbatim from the
 * component. The card and its two sections render from this one object.
 */
import { useState } from "react";
import {
  useSecurityStatus,
  useChangeEmail,
  useResendVerification,
  useCancelEmailChange,
} from "@/hooks/useSecurity";
import { useChangePassword, calculatePasswordStrength } from "@/hooks/use-settings";

export function useEmailPasswordCard() {
  const { data: security, isLoading } = useSecurityStatus();
  const changeEmail = useChangeEmail();
  const resendVerification = useResendVerification();
  const cancelEmailChange = useCancelEmailChange();
  const changePassword = useChangePassword();

  const [showEditEmail, setShowEditEmail] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [emailPassword, setEmailPassword] = useState("");

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordErrors, setPasswordErrors] = useState<string[]>([]);

  const passwordStrength = calculatePasswordStrength(newPassword);

  const handleEmailChange = () => {
    changeEmail.mutate(
      { newEmail, password: emailPassword },
      {
        onSuccess: () => {
          setShowEditEmail(false);
          setNewEmail("");
          setEmailPassword("");
        },
      }
    );
  };

  const handlePasswordChange = () => {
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
    security,
    isLoading,
    changeEmail,
    resendVerification,
    cancelEmailChange,
    changePassword,
    showEditEmail,
    setShowEditEmail,
    newEmail,
    setNewEmail,
    emailPassword,
    setEmailPassword,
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
    handleEmailChange,
    handlePasswordChange,
  };
}

export type EmailPasswordCardState = ReturnType<typeof useEmailPasswordCard>;
