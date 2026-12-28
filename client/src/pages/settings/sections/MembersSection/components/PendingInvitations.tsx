import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { formatDistanceToNow } from "date-fns";
import { Mail, RotateCw, X } from "lucide-react";
import { INVITABLE_ROLES } from "@shared/household-members";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  usePendingInvitations,
  useResendInvitation,
  useRevokeInvitation,
  type PendingInvitation,
} from "@/hooks/use-household-invitations";
import {
  isHouseholdActionOnline,
  subscribeHouseholdConnectivity,
  useHouseholdActionConfirmation,
} from "@/hooks/household-action-online";
import { userErrorMessage } from "@/lib/errorCopy";
import { ROLE_LABELS } from "../roleDescriptions";

interface PendingInvitationsProps {
  canManage: boolean;
  canResendAdminInvitations?: boolean;
}

/**
 * AH-05: the owner's and admins' view of invitations nobody has accepted yet,
 * with resend (a new link and a fresh expiry) and revoke (after a confirm).
 */
export function PendingInvitations({ canManage, canResendAdminInvitations = false }: PendingInvitationsProps) {
  const invitations = usePendingInvitations(canManage);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);

  if (!canManage) {
    return null;
  }

  const isReading = invitations.fetchStatus === "paused" || invitations.fetchStatus === "fetching";
  const waiting = invitations.fetchStatus === "paused" || (!online && invitations.data === undefined && !invitations.isError);

  return (
    <section aria-labelledby="pending-invitations-heading" className="mt-6">
      <h3 id="pending-invitations-heading" className="text-sm font-medium">
        Pending invitations
      </h3>
      {(waiting || !online) && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {waiting ? "Waiting for a connection to load invitations." : "You're offline. Reconnect to manage invitations."}
        </p>
      )}
      {invitations.isError ? (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          <span>
            Could not load invitations. {userErrorMessage(invitations.error, "Please try again.")}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!online || isReading}
            onClick={() => { if (isHouseholdActionOnline()) void invitations.refetch({ cancelRefetch: false }); }}
          >
            Try again
          </Button>
        </div>
      ) : waiting ? null : invitations.isLoading || invitations.data === undefined ? (
        <p role="status" className="mt-2 text-sm text-muted-foreground">Loading invitations…</p>
      ) : invitations.data.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No invitations are waiting.</p>
      ) : (
        <ul className="mt-2 divide-y rounded-md border" aria-label="Pending invitations">
          {invitations.data.map((invitation) => (
            <InvitationRow
              key={invitation.id}
              invitation={invitation}
              canWrite={!isReading}
              isCurrentInvitation={invitations.isCurrentInvitation}
              canResend={INVITABLE_ROLES.includes(invitation.role) &&
                (invitation.role !== "admin" || canResendAdminInvitations)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function useInvitationConsent(allowed: boolean, isCurrentInvitation: (invitation: PendingInvitation) => boolean) {
  const eligibility = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    if (!allowed) return;
    eligibility.current = Symbol();
    return () => { eligibility.current = null; };
  }, [allowed]);

  return () => {
    const accepted = eligibility.current;
    if (accepted === null) return undefined;
    // A restored permission gives later actions a new token. It cannot revive this consent.
    return (invitation: PendingInvitation) => eligibility.current === accepted && isCurrentInvitation(invitation);
  };
}

function InvitationRow({
  invitation, canResend, canWrite, isCurrentInvitation,
}: {
  invitation: PendingInvitation;
  canResend: boolean;
  canWrite: boolean;
  isCurrentInvitation: (invitation: PendingInvitation) => boolean;
}) {
  const resend = useResendInvitation();
  const revoke = useRevokeInvitation();
  const captureResendConsent = useInvitationConsent(canResend, isCurrentInvitation);
  const captureRevokeConsent = useInvitationConsent(true, isCurrentInvitation);
  const confirmation = useHouseholdActionConfirmation(JSON.stringify([
    invitation.id, invitation.email, invitation.role, invitation.expiresAt, invitation.createdAt, invitation.invitedBy,
  ]));
  const actionsDisabled = !canWrite || !confirmation.online || resend.isPending || revoke.isPending;
  const canSubmit = () => !actionsDisabled && isHouseholdActionOnline() && isCurrentInvitation(invitation);
  const expires = formatDistanceToNow(new Date(invitation.expiresAt), { addSuffix: true });

  return (
    <li className="flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="flex min-w-0 items-center gap-2">
        <Mail className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate text-sm font-medium">{invitation.email}</span>
        <Badge variant="outline" className="text-xs">
          {ROLE_LABELS[invitation.role]}
        </Badge>
        <span className="text-xs text-muted-foreground">Expires {expires}</span>
      </div>
      <div className="flex items-center gap-2">
        {canResend && (
          <Button
            variant="outline"
            size="sm"
            disabled={actionsDisabled}
            onClick={() => {
              const verifyCurrent = captureResendConsent();
              if (verifyCurrent && canSubmit()) resend.mutate({ ...invitation, verifyCurrent });
            }}
            aria-label={`Resend invitation to ${invitation.email}`}
          >
            <RotateCw className="mr-1 h-4 w-4" aria-hidden="true" />
            Resend
          </Button>
        )}
        <AlertDialog open={confirmation.open} onOpenChange={(open) => confirmation.setOpen(open && canSubmit())}>
          <AlertDialogTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              disabled={actionsDisabled}
              className="text-destructive"
              aria-label={`Revoke invitation to ${invitation.email}`}
            >
              <X className="mr-1 h-4 w-4" aria-hidden="true" />
              Revoke
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Revoke this invitation?</AlertDialogTitle>
              <AlertDialogDescription>
                The invitation link for {invitation.email} will stop working straight away. You can
                invite them again later.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep invitation</AlertDialogCancel>
              <AlertDialogAction
                disabled={actionsDisabled}
                onClick={(event) => {
                  const verifyCurrent = captureRevokeConsent();
                  if (!verifyCurrent || !canSubmit() || !confirmation.claim()) {
                    event.preventDefault();
                    confirmation.setOpen(false);
                    return;
                  }
                  revoke.mutate({ ...invitation, verifyCurrent });
                }}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                Revoke invitation
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </li>
  );
}
