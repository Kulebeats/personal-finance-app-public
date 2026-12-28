import { HouseholdRosterRetry } from "@/components/HouseholdRosterRetry";
import { Button } from "@/components/ui/button";
import { useHouseholdMembers, useProfile } from "@/hooks/use-settings";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { HOUSEHOLD_ROLES } from "@shared/household-members";

export function useConsentAuthority() {
  const profile = useProfile();
  const roster = useHouseholdMembers();
  const scope = captureOperationLifetime()?.expectations;
  const subject = profile.data?.id;
  const hasProfile = typeof subject === "string" && !!subject && !profile.isError && !profile.error && profile.fetchStatus !== "paused";
  const matchesScope = !scope || (scope.subject === subject && !!scope.household);
  const profileId = hasProfile && matchesScope ? subject : undefined;
  // The roster hook retains an accepted roster across transient failures and withholds it after a refusal.
  const member = profileId && roster.fetchStatus !== "paused"
    ? roster.data?.find(row => row?.userId === profileId && HOUSEHOLD_ROLES.includes(row.role))
    : undefined;
  const role = member?.role;
  return { profile, roster, profileId, member, role, canManage: role === "owner" || role === "admin" };
}

export function ConsentAuthorityFeedback({ authority, online }: {
  authority: ReturnType<typeof useConsentAuthority>;
  online: boolean;
}) {
  const { profile, roster, role } = authority;
  const profileFailed = profile.isError || !!profile.error;
  const rosterFailed = roster.isError || !!roster.error;
  const checking = profile.isFetching || roster.isFetching || profile.isPending || roster.isPending ||
    profile.fetchStatus === "paused" || roster.fetchStatus === "paused";

  return <>
    {profileFailed && (
      <div className="flex flex-wrap items-baseline gap-2">
        <span role="status">Your profile could not be loaded.</span>
        <Button type="button" variant="link" size="sm" className="h-auto p-0"
          disabled={!online || profile.isFetching || profile.fetchStatus === "paused"}
          onClick={() => { void profile.refetch({ cancelRefetch: false }); }}>
          Retry loading your profile
        </Button>
      </div>
    )}
    {rosterFailed && <HouseholdRosterRetry onRetry={roster.refetch}
      isRetrying={!online || roster.isFetching || roster.fetchStatus === "paused"} />}
    {online && !role && !profileFailed && !rosterFailed && (
      <p role="status">{checking ? "Checking household permissions…" : "Household permissions could not be verified."}</p>
    )}
  </>;
}
