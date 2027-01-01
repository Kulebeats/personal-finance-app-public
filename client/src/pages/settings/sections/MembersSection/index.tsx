import { Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ErrorBoundary } from "@/features/settings/components/ErrorBoundary";
import { LoadingSection } from "@/features/settings/components/LoadingSection";
import { SettingsCard } from "@/features/settings/components/SettingsCard";
import { Button } from "@/components/ui/button";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { useHouseholdMembers, useProfile } from "@/hooks/use-settings";
import { userErrorMessage } from "@/lib/errorCopy";
import { SharedViewsCard } from "@/features/settings/saved-views/SharedViewsCard";
import { AddMemberDialog } from "./components/AddMemberDialog";
import { LeaveHouseholdButton } from "./components/LeaveHouseholdButton";
import { MemberList } from "./components/MemberList";
import { PendingInvitations } from "./components/PendingInvitations";
import { RolePermissions } from "./components/RolePermissions";

function InviteMemberAction({ canInviteAdmin, rosterNotice }: { canInviteAdmin: boolean; rosterNotice: ReactNode }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement
      ) {
        return;
      }

      if (event.key === "n" || event.key === "N") {
        event.preventDefault();
        setOpen(true);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <div className="flex items-center gap-2">
      <AddMemberDialog canInviteAdmin={canInviteAdmin} open={open} onOpenChange={setOpen} rosterNotice={rosterNotice} />
      <span className="text-xs text-muted-foreground">
        Press <kbd className="px-1.5 py-0.5 text-xs font-mono bg-muted rounded border">N</kbd> to add
      </span>
    </div>
  );
}

export default function MembersSection() {
  const membersQuery = useHouseholdMembers();
  const { data: members, isLoading, isError: hasLoadFailed } = membersQuery;
  const { data: profile } = useProfile();
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const paused = membersQuery.fetchStatus === "paused";

  const currentUserRole = members?.find((m) => m.userId === profile?.id)?.role;
  const canManageRoles = currentUserRole === "owner" || currentUserRole === "admin";
  const rosterNotice = hasLoadFailed ? (
    <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
      <span>
        Could not load members. {userErrorMessage(membersQuery.error, "Please try again.")}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={!online || paused || membersQuery.isFetching}
        onClick={() => { if (isHouseholdActionOnline()) void membersQuery.refetch({ cancelRefetch: false }); }}>
        Retry
      </Button>
    </div>
  ) : members === undefined && (paused || !online) && (
    <p role="status" className="text-sm text-muted-foreground">Waiting for a connection to load members.</p>
  );

  return (
    <ErrorBoundary sectionName="Members">
      <Suspense fallback={<LoadingSection variant="list" />}>
        <SettingsCard
          title="Household Members"
          description="Manage who has access to your household finances."
          isLoading={isLoading}
          action={
            canManageRoles && (
              <InviteMemberAction key={currentUserRole} canInviteAdmin={currentUserRole === "owner"} rosterNotice={rosterNotice} />
            )
          }
        >
          {rosterNotice}
          {members !== undefined && (
            <MemberList members={members} currentUserId={profile?.id} />
          )}

          <PendingInvitations
            canManage={canManageRoles}
            canResendAdminInvitations={currentUserRole === "owner"}
          />

          <div className="mt-4 flex justify-end">
            <LeaveHouseholdButton currentUserRole={currentUserRole} />
          </div>

          <RolePermissions />

          <div className="mt-6">
            <SharedViewsCard key={canManageRoles ? "manage" : "apply"} canManage={canManageRoles} />
          </div>
        </SettingsCard>
      </Suspense>
    </ErrorBoundary>
  );
}
