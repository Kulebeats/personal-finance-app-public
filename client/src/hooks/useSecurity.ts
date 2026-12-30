import { toastActionError } from "@/lib/actionErrorToast";
import { protectedFetch } from "@/lib/protected-fetch";
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
// apiCall attaches the x-csrf-token header (raw fetch 403s under CSRF
// enforcement) and self-heals on a stale token.
import { apiCall, securityApi } from "@/lib/api";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { throwIfResNotOk } from "@/lib/queryClient";
import { invalidateSession } from "@/lib/session";

// Types
export interface SecurityStatus {
  email: string;
  emailVerified: boolean;
  pendingEmail: string | null;
  hasPassword: boolean;
  emailServiceConfigured: boolean;
  createdAt: string;
}

/** AH-11: MFA is required for every member; `state` says where this one stands. */
export type MfaPolicy =
  | { required: true; state: "compliant" }
  | { required: true; state: "grace" | "enrolment_required"; graceEndsAt: string; daysRemaining: number };

export interface MfaStatus {
  mfaEnabled: boolean;
  backupCodesRemaining: number;
  lowCodesWarning: boolean;
  policy?: MfaPolicy | null;
  /** False once MFA is mandatory for this member (past the grace). */
  canDisable?: boolean;
}

export interface Session {
  id: string;
  deviceName: string | null;
  deviceType: string | null;
  browser: string | null;
  os: string | null;
  ipAddress: string | null;
  location: string | null;
  isTrusted: boolean;
  /** Older responses omit the current-device marker. */
  isCurrent?: boolean;
  lastActiveAt: string;
  createdAt: string;
}

export interface LoginHistoryEntry {
  id: string;
  loginTime: string;
  deviceName: string | null;
  ipAddress: string | null;
  location: string | null;
  success: boolean;
  failureReason: string | null;
}

// Fetch security status
async function fetchSecurityStatus(): Promise<SecurityStatus> {
  const response = await protectedFetch("/api/settings/security", {
    credentials: "include",
  });

  await throwIfResNotOk(response);

  const data = await response.json();
  return data.data;
}

export function useSecurityStatus() {
  return useQuery({
    queryKey: ["security-status"],
    queryFn: fetchSecurityStatus,
  });
}

// Fetch MFA status with backup codes info.
// Real route: server/routes/security.ts mounts security.mfa.ts at "/mfa",
// and server/routes.ts mounts security.ts at "/api/settings/security" — so
// the full path is /api/settings/security/mfa/status (NOT /api/security/...).
// The handler always returns 200 (mfaEnabled defaults to false for a user
// who never enabled MFA), so a non-2xx response here is a genuine failure
// and must surface as an error rather than default to "MFA disabled".
async function fetchMfaStatus(): Promise<MfaStatus> {
  const response = await protectedFetch("/api/settings/security/mfa/status", {
    credentials: "include",
  });

  await throwIfResNotOk(response);

  const data = await response.json();
  return data.data;
}

export function useMfaStatus() {
  return useQuery({
    queryKey: ["mfa-status"],
    queryFn: fetchMfaStatus,
    staleTime: 5 * 60 * 1000, // 5 minutes
  });
}

export interface EmailActionConsent {
  operation: OperationLifetime | null;
  assertCurrent: () => void;
}

export class EmailStatusChangedError extends Error {
  constructor() {
    super("Review the current email status before choosing this action again.");
  }
}

export class EmailEditDismissedError extends Error {}

const guardedEmailMutation = { networkMode: "always", retry: false, meta: { suppressErrorToast: true } } as const;

function emailActionRequest<T>(endpoint: string, options: RequestInit, consent: EmailActionConsent | void) {
  if (!consent) return apiCall<T>(endpoint, options);
  consent.assertCurrent();
  return apiCall<T>(endpoint, options, true, false, consent.operation, consent.assertCurrent);
}

function emailActionError(title: string, error: Error) {
  if (error instanceof EmailEditDismissedError) return;
  toastActionError(title, error, error instanceof EmailStatusChangedError ? error.message : undefined);
}

// Change email
type ChangeEmailData = { newEmail: string } & (
  | { password: string; consent?: undefined }
  | { takePassword: () => string; consent: EmailActionConsent }
);

interface VerificationRequestResponse {
  data?: { delivery: "accepted" | "unavailable" | "unknown" | "not_required" };
}

function acknowledgeVerificationRequest(response?: VerificationRequestResponse) {
  const delivery = response?.data?.delivery;
  if (delivery === "accepted") {
    toast.success("Verification email accepted for delivery.", {
      description: "Check your inbox and spam folder.",
    });
    return;
  }
  if (delivery === "not_required") {
    toast.success("Your email is already verified.", {
      description: "Reload the page to refresh your verification status.",
    });
    return;
  }
  toast.success("Verification requested. Email delivery is not confirmed.", {
    description: "If no link arrives, try resending.",
  });
}

interface ChangeEmailResponse extends VerificationRequestResponse {
  success: boolean;
  message: string;
  devVerifyUrl?: string;
  devMessage?: string;
}

async function changeEmail(data: ChangeEmailData): Promise<ChangeEmailResponse> {
  const { newEmail, consent } = data;
  const password = "takePassword" in data ? data.takePassword() : data.password;
  return emailActionRequest<ChangeEmailResponse>("/settings/security/email/change", {
    method: "POST",
    body: JSON.stringify({ newEmail, password }),
  }, consent);
}

export function useChangeEmail(guarded = false) {
  const queryClient = useQueryClient();

  return useMutation({
    ...(guarded ? guardedEmailMutation : {}),
    mutationFn: changeEmail,
    onSuccess: (data) => {
      if (data.devVerifyUrl) {
        // In dev mode, show the verification link in toast (URL visible for easy copy)
        toast.success(
          `${data.devMessage} Copy link: ${data.devVerifyUrl}`,
          { duration: 30000 }
        );
      } else {
        acknowledgeVerificationRequest(data);
      }
      queryClient.invalidateQueries({ queryKey: ["security-status"] });
    },
    onError: (error: Error) => {
      emailActionError("The email address could not be changed.", error);
    },
  });
}

// Verify email
async function verifyEmail(token: string): Promise<void> {
  await apiCall("/settings/security/email/verify", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function useVerifyEmail() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: verifyEmail,
    onSuccess: () => {
      toast.success("Email verified successfully!");
      queryClient.invalidateQueries({ queryKey: ["security-status"] });
      invalidateSession();
    },
    onError: (error: Error) => {
      toastActionError("The email address could not be verified.", error);
    },
  });
}

// Resend verification email
async function resendVerification(consent: EmailActionConsent | void): Promise<VerificationRequestResponse> {
  return emailActionRequest<VerificationRequestResponse>("/settings/security/email/resend", { method: "POST" }, consent);
}

export function useResendVerification(guarded = false) {
  return useMutation({
    ...(guarded ? guardedEmailMutation : {}),
    mutationFn: resendVerification,
    onSuccess: acknowledgeVerificationRequest,
    onError: (error: Error) => {
      emailActionError("The verification email could not be sent.", error);
    },
  });
}

// Cancel email change
async function cancelEmailChange(consent: EmailActionConsent | void): Promise<void> {
  await emailActionRequest("/settings/security/email/cancel", { method: "POST" }, consent);
}

export function useCancelEmailChange(guarded = false) {
  const queryClient = useQueryClient();

  return useMutation({
    ...(guarded ? guardedEmailMutation : {}),
    mutationFn: cancelEmailChange,
    onSuccess: () => {
      toast.success("Email change cancelled");
      queryClient.invalidateQueries({ queryKey: ["security-status"] });
    },
    onError: (error: Error) => {
      emailActionError("The email change could not be cancelled.", error);
    },
  });
}

// Fetch sessions
async function fetchSessions(operation: OperationLifetime | null): Promise<Session[]> {
  const response = await protectedFetch("/api/settings/security/sessions", {
    credentials: "include",
  }, operation);

  await throwIfResNotOk(response);

  const body: { data: { sessions: Session[] } } = await response.json();
  return body.data.sessions;
}

export function useSessions() {
  // Signing out a device renews this session. A refetch from the old page must not run without its identity.
  const [operation] = useState(captureOperationLifetime);
  return useQuery({
    queryKey: ["security-sessions"],
    queryFn: () => fetchSessions(operation),
  });
}

// Revoke session. Step-up gated — routed through apiCall so a 401
// STEP_UP_REQUIRED opens the password dialog and retries after re-auth.
async function revokeSession(sessionId: string): Promise<void> {
  await securityApi.revokeSession(sessionId);
}

export function useRevokeSession() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: revokeSession,
    onSuccess: () => {
      toast.success("Session revoked");
      queryClient.invalidateQueries({ queryKey: ["security-sessions"] });
      invalidateSession();
    },
    onError: (error: Error) => {
      toastActionError("The session could not be signed out.", error);
    },
  });
}

// Revoke all other sessions. Step-up gated — see revokeSession.
async function revokeAllOtherSessions(): Promise<void> {
  await securityApi.revokeAllOtherSessions();
}

export function useRevokeAllOtherSessions() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: revokeAllOtherSessions,
    onSuccess: () => {
      toast.success("All other sessions revoked");
      queryClient.invalidateQueries({ queryKey: ["security-sessions"] });
      invalidateSession();
    },
    onError: (error: Error) => {
      toastActionError("The other sessions could not be signed out.", error);
    },
  });
}

// Fetch login history
async function fetchLoginHistory(): Promise<LoginHistoryEntry[]> {
  const response = await protectedFetch("/api/settings/security/login-history", {
    credentials: "include",
  });

  await throwIfResNotOk(response);

  const data = await response.json();
  return data.data.history;
}

export function useLoginHistory() {
  return useQuery({
    queryKey: ["security-login-history"],
    queryFn: fetchLoginHistory,
  });
}
