import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useUpdateMemberRole, useRemoveMember } from "@/hooks/use-settings";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { canManageMember, MemberActionChangedError, sameMembership, type MemberActionIntent } from "@/hooks/member-action-intent";
import type { HouseholdMember } from "@/hooks/use-settings";
import type { HouseholdRole } from "@shared/household-members";
import {
  captureOperationLifetime,
  subscribeOperationLifetimeRetirement,
  type OperationLifetime,
} from "@/lib/operation-lifetime";
import { MemberRow } from "./MemberRow";

interface MemberListProps {
  members: HouseholdMember[];
  currentUserId: string | undefined;
}

interface ReviewRemoval {
  phase: "review";
  intent: MemberActionIntent;
}

interface WaitingRemoval {
  phase: "waiting";
  intent: MemberActionIntent;
  timer: ReturnType<typeof setTimeout>;
  toastId: ReturnType<typeof toast>;
}

type Removal =
  | ReviewRemoval
  | WaitingRemoval
  | { phase: "submitting"; intent: MemberActionIntent };

const removalDelay = 5000;

function stopWaiting(removal: Removal | null) {
  if (removal?.phase !== "waiting") return;
  clearTimeout(removal.timer);
  toast.dismiss(removal.toastId);
}

export function MemberList({ members, currentUserId }: MemberListProps) {
  const updateRole = useUpdateMemberRole();
  const removeMember = useRemoveMember();
  const isOnline = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [removalCancelledOffline, setRemovalCancelledOffline] = useState(false);
  const [connectionLossCount, setConnectionLossCount] = useState(0);
  const connectionLosses = useRef(0);
  // Claim transitions synchronously, before React commits the disabled UI.
  const activeRemoval = useRef<Removal | null>(null);
  const activeRole = useRef<MemberActionIntent | null>(null);
  const committedRoster = useRef<{
    actor: HouseholdMember | undefined;
    members: HouseholdMember[];
    operation: OperationLifetime | null;
  } | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const returnFocusTo = useRef<HTMLButtonElement | null>(null);

  const actor = members.find((member) => member.userId === currentUserId);
  const isActorOwner = actor?.role === "owner";
  const canManageRoles = isActorOwner || actor?.role === "admin";
  const confirmation = removal?.phase === "review" ? removal : null;

  const clearRemoval = useCallback((entry: Removal) => {
    if (activeRemoval.current !== entry) return false;
    activeRemoval.current = null;
    entry.intent.retire();
    stopWaiting(entry);
    setRemoval(null);
    return true;
  }, []);

  const cancelRemovalOffline = useCallback((entry: Removal) => {
    if (entry.phase !== "submitting" && clearRemoval(entry)) setRemovalCancelledOffline(true);
  }, [clearRemoval]);

  useLayoutEffect(() => {
    const unsubscribeLifetime = subscribeOperationLifetimeRetirement((operation) => {
      const entry = activeRemoval.current;
      if (entry && entry.phase !== "submitting" && entry.intent.operation === operation) clearRemoval(entry);
    });
    // Retire unsent intent at the disconnect itself, even if React only renders after reconnect.
    const unsubscribeOnline = subscribeHouseholdConnectivity(online => {
      if (online) return;
      setConnectionLossCount(++connectionLosses.current);
      const entry = activeRemoval.current;
      if (entry) cancelRemovalOffline(entry);
    });
    return () => {
      unsubscribeOnline();
      unsubscribeLifetime();
      committedRoster.current = null;
      const entry = activeRemoval.current;
      activeRemoval.current = null;
      entry?.intent.retire();
      activeRole.current?.retire();
      stopWaiting(entry);
    };
  }, [cancelRemovalOffline, clearRemoval]);

  useLayoutEffect(() => {
    const operation = captureOperationLifetime();
    committedRoster.current = { actor, members, operation };
    const entry = activeRemoval.current;
    if (!entry) return;

    const target = members.find((member) => member.userId === entry.intent.target.userId);
    if (operation !== entry.intent.operation ||
        !sameMembership(entry.intent.actor, actor) || !sameMembership(entry.intent.target, target)) {
      if (entry.phase === "submitting") entry.intent.retire();
      else clearRemoval(entry);
    }
  }, [actor, members, clearRemoval]);

  const handleRoleChange = (member: HouseholdMember, newRole: HouseholdRole) => {
    const roster = committedRoster.current;
    if (!isHouseholdActionOnline() || connectionLossCount !== connectionLosses.current || updateRole.isPending || activeRole.current) return;
    if (!roster?.actor || roster.operation !== captureOperationLifetime()) return;
    const target = roster.members.find(({ userId }) => userId === member.userId);
    if (!target || !sameMembership(member, target) || !canManageMember(roster.actor, target)) return;
    if (newRole === target.role || newRole === "owner" || (newRole === "admin" && roster.actor.role !== "owner")) return;

    const intent = updateRole.captureIntent(roster.actor, target, roster.operation);
    activeRole.current = intent;
    updateRole.mutate({ userId: member.userId, role: newRole, intent }, {
      onSettled: () => { if (activeRole.current === intent) activeRole.current = null; },
    });
  };

  const handleRemoveMember = (member: HouseholdMember, trigger: HTMLButtonElement) => {
    const roster = committedRoster.current;
    if (!isHouseholdActionOnline() || activeRemoval.current || !roster?.actor || roster.operation !== captureOperationLifetime()) return;
    const target = roster.members.find(({ userId }) => userId === member.userId);
    if (!target || !sameMembership(member, target) || !canManageMember(roster.actor, target)) return;

    returnFocusTo.current = trigger;
    const entry: Removal = { phase: "review", intent: removeMember.captureIntent(roster.actor, target, roster.operation) };
    activeRemoval.current = entry;
    setRemovalCancelledOffline(false);
    setRemoval(entry);
  };

  const isCurrent = (entry: Removal) =>
    activeRemoval.current === entry && entry.intent.operation === captureOperationLifetime();

  const hasCurrentMembership = (entry: Removal) => {
    if (entry.intent.isCurrent()) return true;
    if (clearRemoval(entry)) toast(new MemberActionChangedError().message);
    return false;
  };

  const executeRemoval = (waiting: WaitingRemoval) => {
    if (!isCurrent(waiting)) return;
    if (!isHouseholdActionOnline()) {
      cancelRemovalOffline(waiting);
      return;
    }
    if (!hasCurrentMembership(waiting)) return;
    const submitting: Removal = { phase: "submitting", intent: waiting.intent };
    activeRemoval.current = submitting;
    stopWaiting(waiting);
    setRemoval(submitting);
    removeMember.mutate(waiting.intent, {
      onSettled: () => { clearRemoval(submitting); },
    });
  };

  const confirmRemoveMember = (entry: ReviewRemoval) => {
    if (!isCurrent(entry)) return;
    if (!isHouseholdActionOnline()) {
      cancelRemovalOffline(entry);
      return;
    }
    if (!hasCurrentMembership(entry)) return;
    const waiting: WaitingRemoval = {
      phase: "waiting",
      intent: entry.intent,
      timer: setTimeout(() => executeRemoval(waiting), removalDelay),
      toastId: toast("Member will be removed", {
        description: `${entry.intent.target.name} will be removed in 5 seconds`,
        duration: removalDelay,
        action: {
          label: "Undo",
          onClick: () => {
            if (!isCurrent(waiting) || !clearRemoval(waiting)) return;
            toast("Removal cancelled");
          },
        },
      }),
    };
    activeRemoval.current = waiting;
    setRemoval(waiting);
  };

  if (members.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No members found in this household.
      </p>
    );
  }

  return (
    <div ref={list} tabIndex={-1} className="space-y-3">
      {/* Screen reader announcements */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {confirmation && `Remove member confirmation dialog opened for ${confirmation.intent.target.name}`}
      </div>

      {((!isOnline && canManageRoles) || removalCancelledOffline) && (
        <div role="status" className="space-y-1 text-sm text-muted-foreground">
          {!isOnline && canManageRoles && <p>You're offline. Reconnect to change roles or remove members.</p>}
          {removalCancelledOffline && <p>Removal cancelled. Their access is unchanged. Confirm again when you're online.</p>}
        </div>
      )}

      {members.map((member) => (
        <MemberRow
          key={member.userId}
          member={member}
          currentUserId={currentUserId}
          canManageRoles={canManageRoles}
          isActorOwner={isActorOwner}
          canEditRole={canManageMember(actor, member)}
          isRolePending={updateRole.isPending}
          removalBlocked={removal !== null || !isOnline}
          isOnline={isOnline}
          connectionLossCount={connectionLossCount}
          focusMemberList={() => list.current?.focus()}
          handleRoleChange={handleRoleChange}
          handleRemoveMember={handleRemoveMember}
        />
      ))}

      <AlertDialog
        open={!!confirmation}
        onOpenChange={(open) => {
          if (!open && confirmation) clearRemoval(confirmation);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (activeRemoval.current?.phase === "review") return;
          const trigger = returnFocusTo.current;
          (trigger?.isConnected ? trigger : list.current)?.focus();
          returnFocusTo.current = null;
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Member</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to remove{" "}
              <span className="font-semibold">{confirmation?.intent.target.name}</span> from
              the household? Removing them revokes their access to household data.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={(event) => {
              event.preventDefault();
              if (confirmation) clearRemoval(confirmation);
            }}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={!isOnline}
              onClick={(event) => {
                event.preventDefault();
                if (confirmation) confirmRemoveMember(confirmation);
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove Member
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
