/**
 * Pending-invitations screen (AH-05): list, resend and revoke. Each calls a
 * route in server/modules/household/household.routes.ts through apiCall, which
 * adds the CSRF token to the mutating requests. The server answers only owners
 * and admins (invitations.controller.ts).
 */
import { useQuery, useQueryClient, type MutateOptions, type QueryClient, type UseMutationResult } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import { apiCall } from "@/lib/api";
import { toastActionError } from "@/lib/actionErrorToast";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import type { InvitationSummary } from "@/hooks/use-household-membership";
import { HouseholdActionOfflineError, useHouseholdActionMutation } from "./household-action-online";
import { captureInvitationAuthority, InvitationAuthorityChangedError } from "./invitation-authority";

export const INVITATIONS_QUERY_KEY = ["householdInvitations"];

export interface PendingInvitation extends InvitationSummary {
  invitedBy: string;
}

type InvitationInput = PendingInvitation & {
  verifyCurrent?: (invitation: PendingInvitation) => boolean;
};
type InvitationAttempt = {
  invitation: InvitationInput;
  operation: OperationLifetime | null;
  authority: ReturnType<typeof captureInvitationAuthority>;
};
type InvitationOptions<T> = MutateOptions<T, Error, InvitationInput, undefined>;

class UnverifiedInvitationError extends Error {
  constructor() {
    super("The invitation could not be verified. Review the current list before trying again.");
  }
}

function hasCurrentInvitation(queryClient: QueryClient, invitation: PendingInvitation, allowUncached = false) {
  const current = queryClient.getQueryState<PendingInvitation[]>(INVITATIONS_QUERY_KEY);
  if (!current) return allowUncached;
  if (current.status !== "success" || current.fetchStatus !== "idle" || current.isInvalidated) return false;
  return current.data?.some(row =>
    row?.id === invitation.id && row.email === invitation.email && row.role === invitation.role &&
    row.expiresAt === invitation.expiresAt && row.createdAt === invitation.createdAt &&
    row.invitedBy === invitation.invitedBy,
  ) ?? false;
}

function invitationErrorGuidance(error: Error, offline: string) {
  if (error instanceof UnverifiedInvitationError || error instanceof InvitationAuthorityChangedError) return error.message;
  if (error instanceof HouseholdActionOfflineError) return offline;
}

export function usePendingInvitations(isEnabled: boolean) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: INVITATIONS_QUERY_KEY,
    queryFn: async (): Promise<PendingInvitation[]> => {
      const response = await apiCall<{ data: { invitations: PendingInvitation[] } }>(
        "/household/invitations",
      );
      const invitations = response?.data?.invitations;
      if (!Array.isArray(invitations)) throw new Error("Invalid pending-invitations response.");
      return invitations;
    },
    enabled: isEnabled,
    retry: false,
  });

  return {
    ...query,
    isCurrentInvitation(invitation: PendingInvitation) {
      return isEnabled && hasCurrentInvitation(queryClient, invitation);
    },
  };
}

function useInvitationAction<T>(action: "resend" | "revoke") {
  const queryClient = useQueryClient();
  const resend = action === "resend";

  const mutation = useHouseholdActionMutation<T, InvitationAttempt>({
    meta: { suppressErrorToast: true },
    mutationFn: ({ invitation, operation, authority }, admission) => {
      const { verifyCurrent } = invitation;
      const beforeSend = () => {
        admission.assertBeforeSend();
        authority.assertCurrent();
        const isCurrent = verifyCurrent ? verifyCurrent(invitation) : hasCurrentInvitation(queryClient, invitation, true);
        if (!isCurrent) throw new UnverifiedInvitationError();
      };
      beforeSend();
      const path = `/household/invitations/${encodeURIComponent(invitation.id)}`;
      return apiCall<T>(resend ? `${path}/resend` : path, { method: resend ? "POST" : "DELETE" },
        true, false, operation, beforeSend);
    },
    onSuccess: (_result, { invitation }) => {
      queryClient.invalidateQueries({ queryKey: INVITATIONS_QUERY_KEY });
      if (resend) {
        toast.success(`Invitation renewed for ${invitation.email}`, {
          description: "The previous link no longer works. If no email arrives, try Resend again.",
        });
      } else {
        toast.success(`Invitation for ${invitation.email} revoked`);
      }
    },
    onError: (error: Error) => {
      toastActionError(
        resend ? "Failed to resend the invitation" : "Failed to revoke the invitation", error,
        invitationErrorGuidance(error, resend ? "Reconnect and choose Resend again." : "Reconnect and confirm the revocation again."),
      );
    },
  });

  const { mutateAsync: execute } = mutation;
  const mutateAsync = useCallback(async (invitation: InvitationInput, options?: InvitationOptions<T>) => {
    const operation = captureOperationLifetime();
    const requireRoster = invitation.verifyCurrent !== undefined && operation?.expectations !== undefined;
    const authority = captureInvitationAuthority(queryClient, operation, resend ? invitation.role : null, requireRoster);
    try {
      return await execute({ invitation, operation, authority }, options && {
        onSuccess: (data, attempt, ...rest) => options.onSuccess?.(data, attempt.invitation, ...rest),
        onError: (error, attempt, ...rest) => options.onError?.(error, attempt.invitation, ...rest),
        onSettled: (data, error, attempt, ...rest) => options.onSettled?.(data, error, attempt.invitation, ...rest),
      });
    } finally {
      authority.dispose();
    }
  }, [execute, queryClient, resend]);
  const mutate = useCallback((invitation: InvitationInput, options?: InvitationOptions<T>) => {
    void mutateAsync(invitation, options).catch(() => { /* The mutation result reports the error. */ });
  }, [mutateAsync]);

  return {
    ...mutation, variables: mutation.variables?.invitation, mutate, mutateAsync,
  } as UseMutationResult<T, Error, InvitationInput, undefined>;
}

export function useResendInvitation() {
  return useInvitationAction<{ data: { invitation: InvitationSummary } }>("resend");
}

export function useRevokeInvitation() {
  return useInvitationAction<void>("revoke");
}
