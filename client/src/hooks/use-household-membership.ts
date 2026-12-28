/**
 * Members-screen mutations (AH-05): invite by email, transfer ownership and
 * leave the household. Each calls a route in
 * server/modules/household/household.routes.ts with the body its controller
 * validates; the request types are shared with the server (Rule 18).
 */
import { toastActionError } from "@/lib/actionErrorToast";
import { useQueryClient, type MutateOptions, type UseMutationResult } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import type { InviteMemberRequest } from "@shared/household-members";
import { apiCall } from "@/lib/api";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { invalidateSession } from "@/lib/session";
import { HouseholdActionOfflineError, useHouseholdActionMutation } from "./household-action-online";
import { captureInvitationAuthority, InvitationAuthorityChangedError } from "./invitation-authority";

const MEMBERS_QUERY_KEY = ["householdMembers"];
const HOUSEHOLD_QUERY_KEYS = [["household"], MEMBERS_QUERY_KEY, ["profile"]];

export interface InvitationSummary {
  id: string;
  email: string;
  role: InviteMemberRequest["role"];
  expiresAt: string;
  createdAt: string;
}

class RetiredInviteDraftError extends Error {
  constructor() {
    super("The invitation draft is no longer current. Review it before sending.");
  }
}

type InviteResult = { data: { invitation: InvitationSummary } };
type InviteOptions = MutateOptions<InviteResult, Error, InviteMemberRequest, undefined>;
type InviteAttempt = {
  request: InviteMemberRequest;
  operation: OperationLifetime | null;
  authority: ReturnType<typeof captureInvitationAuthority>;
  isDraftCurrent?: (request: InviteMemberRequest) => boolean;
};

export function useInviteMember(isDraftCurrent?: (request: InviteMemberRequest) => boolean) {
  const queryClient = useQueryClient();

  const mutation = useHouseholdActionMutation<InviteResult, InviteAttempt>({
    meta: { suppressErrorToast: true },
    mutationFn: ({ request, operation, authority, isDraftCurrent: verifyDraft }, admission) => {
      const beforeSend = () => {
        admission.assertBeforeSend();
        authority.assertCurrent();
        if (verifyDraft && !verifyDraft(request)) throw new RetiredInviteDraftError();
      };
      beforeSend();
      return apiCall<InviteResult>(
        "/household/invite",
        { method: "POST", body: JSON.stringify({ email: request.email, role: request.role }) },
        true, false, operation, beforeSend,
      );
    },
    onSuccess: (_result, { request }) => {
      queryClient.invalidateQueries({ queryKey: ["householdInvitations"] });
      toast.success(`Invitation created for ${request.email}`, {
        description: "If no email arrives, use Resend in Pending invitations.",
      });
    },
    onError: (error: Error) => {
      const guidance = error instanceof RetiredInviteDraftError || error instanceof InvitationAuthorityChangedError ? error.message
        : error instanceof HouseholdActionOfflineError ? "Reconnect and choose Send invitation again."
        : undefined;
      toastActionError("Failed to send the invitation", error, guidance);
    },
  });
  const { mutateAsync: execute } = mutation;
  const mutateAsync = useCallback(async (request: InviteMemberRequest, options?: InviteOptions) => {
    const operation = captureOperationLifetime();
    const authority = captureInvitationAuthority(queryClient, operation, request.role, isDraftCurrent !== undefined);
    try {
      return await execute({ request, operation, authority, isDraftCurrent }, options && {
        onSuccess: (data, attempt, ...rest) => options.onSuccess?.(data, attempt.request, ...rest),
        onError: (error, attempt, ...rest) => options.onError?.(error, attempt.request, ...rest),
        onSettled: (data, error, attempt, ...rest) => options.onSettled?.(data, error, attempt.request, ...rest),
      });
    } finally {
      authority.dispose();
    }
  }, [execute, isDraftCurrent, queryClient]);
  const mutate = useCallback((request: InviteMemberRequest, options?: InviteOptions) => {
    void mutateAsync(request, options).catch(() => { /* The mutation result reports the error. */ });
  }, [mutateAsync]);
  return {
    ...mutation, variables: mutation.variables?.request, mutate, mutateAsync,
  } as UseMutationResult<InviteResult, Error, InviteMemberRequest, undefined>;
}

export function useTransferOwnership() {
  const queryClient = useQueryClient();

  return useHouseholdActionMutation<unknown, string>({
    meta: { suppressErrorToast: true },
    mutationFn: (newOwnerId, admission) =>
      admission.send<unknown>("/household/transfer-ownership", {
        method: "POST",
        body: JSON.stringify({ newOwnerId }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: MEMBERS_QUERY_KEY });
      toast.success("Ownership transferred. You are now an admin.");
      invalidateSession();
    },
    onError: (error: Error) => {
      toastActionError(
        "Failed to transfer ownership", error,
        error instanceof HouseholdActionOfflineError ? "Reconnect and confirm again." : undefined,
      );
    },
  });
}

export function useLeaveHousehold() {
  const queryClient = useQueryClient();

  return useHouseholdActionMutation<unknown, void>({
    meta: { suppressErrorToast: true },
    mutationFn: (_unused, admission) => admission.send<unknown>("/household/leave", { method: "POST" }),
    onSuccess: async () => {
      await Promise.all(
        HOUSEHOLD_QUERY_KEYS.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
      toast.success("You have left the household");
      invalidateSession();
    },
    onError: (error: Error) => {
      toastActionError(
        "Failed to leave the household", error,
        error instanceof HouseholdActionOfflineError ? "Reconnect and confirm again." : undefined,
      );
    },
  });
}
