import { useState, useRef, useEffect } from "react";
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
import { ToastAction } from "@/components/ui/toast";
import { useUpdateMemberRole, useRemoveMember } from "@/hooks/use-settings";
import type { HouseholdMember } from "@/hooks/use-settings";
import type { HouseholdRole } from "@shared/household-members";
import { useToast } from "@/hooks/use-toast";
import { MemberRow } from "./MemberRow";

interface MemberListProps {
  members: HouseholdMember[];
  currentUserId: string | undefined;
}

export function MemberList({ members, currentUserId }: MemberListProps) {
  const updateRole = useUpdateMemberRole();
  const removeMember = useRemoveMember();
  const { toast } = useToast();
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [memberToRemove, setMemberToRemove] = useState<{
    userId: string;
    name: string;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const pendingRemovalTimerRef = useRef<NodeJS.Timeout | null>(null);

  const currentUserRole = members.find((m) => m.userId === currentUserId)?.role;
  const canManageRoles =
    currentUserRole === "owner" || currentUserRole === "admin";
  // Spec §A3: granting or removing admin is owner-only.
  const isActorOwner = currentUserRole === "owner";

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (pendingRemovalTimerRef.current) {
        clearTimeout(pendingRemovalTimerRef.current);
      }
    };
  }, []);

  const handleRoleChange = (userId: string, newRole: HouseholdRole) => {
    updateRole.mutate({ userId, role: newRole });
  };

  const handleRemoveMember = (
    userId: string,
    name: string,
  ) => {
    setMemberToRemove({ userId, name });
    setAnnouncement(`Remove member confirmation dialog opened for ${name}`);
  };

  const executeRemoval = (userId: string) => {
    setRemovingMemberId(userId);
    removeMember.mutate(userId, {
      onSettled: () => {
        setRemovingMemberId(null);
        pendingRemovalTimerRef.current = null;
      },
    });
  };

  const cancelPendingRemoval = () => {
    if (pendingRemovalTimerRef.current) {
      clearTimeout(pendingRemovalTimerRef.current);
      pendingRemovalTimerRef.current = null;
      toast({
        title: "Removal cancelled",
        description: "Member removal has been cancelled",
      });
    }
  };

  const confirmRemoveMember = () => {
    if (!memberToRemove) return;

    // Close the dialog
    setMemberToRemove(null);

    // Show toast with undo action and start 5-second timer
    const timerId = setTimeout(() => {
      executeRemoval(memberToRemove.userId);
    }, 5000);

    pendingRemovalTimerRef.current = timerId;

    toast({
      title: "Member will be removed",
      description: `${memberToRemove.name} will be removed in 5 seconds`,
      action: (
        <ToastAction
          altText="Undo member removal"
          onClick={cancelPendingRemoval}
        >
          Undo
        </ToastAction>
      ),
    });
  };

  if (members.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No members found in this household.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {/* Screen reader announcements */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {announcement}
      </div>

      {members.map((member) => (
        <MemberRow
          key={member.userId}
          member={member}
          currentUserId={currentUserId}
          canManageRoles={canManageRoles}
          isActorOwner={isActorOwner}
          isRolePending={updateRole.isPending}
          isRemovePending={removeMember.isPending}
          removingMemberId={removingMemberId}
          handleRoleChange={handleRoleChange}
          handleRemoveMember={handleRemoveMember}
        />
      ))}

      <AlertDialog
        open={!!memberToRemove}
        onOpenChange={(open) => {
          if (!open) {
            setMemberToRemove(null);
            setAnnouncement("");
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Member</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to remove{" "}
              <span className="font-semibold">{memberToRemove?.name}</span> from
              the household? They will lose access immediately and won't be able
              to view any household data.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmRemoveMember}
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
