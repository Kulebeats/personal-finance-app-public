import { useCallback, useLayoutEffect, useRef, useState } from "react";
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

interface RemovalIntent {
  actor: HouseholdMember;
  target: HouseholdMember;
  operation: OperationLifetime | null;
}

interface ReviewRemoval {
  phase: "review";
  intent: RemovalIntent;
}

interface WaitingRemoval {
  phase: "waiting";
  intent: RemovalIntent;
  timer: ReturnType<typeof setTimeout>;
  toastId: ReturnType<typeof toast>;
}

type Removal =
  | ReviewRemoval
  | WaitingRemoval
  | { phase: "submitting"; intent: RemovalIntent };

const removalDelay = 5000;

function canManageMember(actor: HouseholdMember | undefined, target: HouseholdMember) {
  if (!actor || actor.userId === target.userId || target.role === "owner") return false;
  return actor.role === "owner" || (actor.role === "admin" && target.role !== "admin");
}

function sameMembership(expected: HouseholdMember, actual: HouseholdMember | undefined) {
  return actual?.userId === expected.userId && actual.role === expected.role && actual.joinedAt === expected.joinedAt;
}

function stopWaiting(removal: Removal | null) {
  if (removal?.phase !== "waiting") return;
  clearTimeout(removal.timer);
  toast.dismiss(removal.toastId);
}

export function MemberList({ members, currentUserId }: MemberListProps) {
  const updateRole = useUpdateMemberRole();
  const removeMember = useRemoveMember();
  const [removal, setRemoval] = useState<Removal | null>(null);
  // Claim transitions synchronously, before React commits the disabled UI.
  const activeRemoval = useRef<Removal | null>(null);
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
    stopWaiting(entry);
    setRemoval(null);
    return true;
  }, []);

  useLayoutEffect(() => {
    const unsubscribe = subscribeOperationLifetimeRetirement((operation) => {
      const entry = activeRemoval.current;
      if (entry && entry.phase !== "submitting" && entry.intent.operation === operation) clearRemoval(entry);
    });
    return () => {
      unsubscribe();
      committedRoster.current = null;
      const entry = activeRemoval.current;
      activeRemoval.current = null;
      stopWaiting(entry);
    };
  }, [clearRemoval]);

  useLayoutEffect(() => {
    const operation = captureOperationLifetime();
    committedRoster.current = { actor, members, operation };
    const entry = activeRemoval.current;
    if (!entry || entry.phase === "submitting") return;

    const target = members.find((member) => member.userId === entry.intent.target.userId);
    if (operation !== entry.intent.operation ||
        !sameMembership(entry.intent.actor, actor) || !sameMembership(entry.intent.target, target)) {
      clearRemoval(entry);
    }
  }, [actor, members, clearRemoval]);

  const handleRoleChange = (userId: string, newRole: HouseholdRole) => {
    updateRole.mutate({ userId, role: newRole });
  };

  const handleRemoveMember = (member: HouseholdMember, trigger: HTMLButtonElement) => {
    const roster = committedRoster.current;
    if (activeRemoval.current || !roster?.actor || roster.operation !== captureOperationLifetime()) return;
    const target = roster.members.find(({ userId }) => userId === member.userId);
    if (!target || !sameMembership(member, target) || !canManageMember(roster.actor, target)) return;

    returnFocusTo.current = trigger;
    const entry: Removal = { phase: "review", intent: { actor: roster.actor, target, operation: roster.operation } };
    activeRemoval.current = entry;
    setRemoval(entry);
  };

  const isCurrent = (entry: Removal) =>
    activeRemoval.current === entry && entry.intent.operation === captureOperationLifetime();

  const executeRemoval = (waiting: WaitingRemoval) => {
    if (!isCurrent(waiting)) return;
    const submitting: Removal = { phase: "submitting", intent: waiting.intent };
    activeRemoval.current = submitting;
    stopWaiting(waiting);
    setRemoval(submitting);
    removeMember.mutate(waiting.intent.target.userId, {
      onSettled: () => { clearRemoval(submitting); },
    });
  };

  const confirmRemoveMember = (entry: ReviewRemoval) => {
    if (!isCurrent(entry)) return;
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

      {members.map((member) => (
        <MemberRow
          key={member.userId}
          member={member}
          currentUserId={currentUserId}
          canManageRoles={canManageRoles}
          isActorOwner={isActorOwner}
          canEditRole={canManageMember(actor, member)}
          isRolePending={updateRole.isPending}
          removalBlocked={removal !== null}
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
