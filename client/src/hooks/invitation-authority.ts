import type { QueryClient } from "@tanstack/react-query";
import type { HouseholdMemberDto, InvitableRole } from "@shared/household-members";
import { subscribeOperationLifetimeRetirement, type OperationLifetime } from "@/lib/operation-lifetime";

const rosterKey = ["householdMembers"] as const;
const profileKey = ["profile"] as const;
type RosterReadError = Error & { status?: number; authorityWithheld?: true };

export class InvitationAuthorityChangedError extends Error {
  constructor() {
    super("Household invitation permissions could not be verified. Review the current roster before sending again.");
  }
}

export function captureInvitationAuthority(
  queryClient: QueryClient,
  operation: OperationLifetime | null,
  inviteRole: InvitableRole | null,
  requireRoster: boolean,
) {
  const initialProfile = queryClient.getQueryData<{ id: string }>(profileKey);
  const subject = operation?.expectations?.subject ?? initialProfile?.id;
  let rosterKnown = requireRoster;
  let profileKnown = initialProfile !== undefined;
  let grantingRole: "owner" | "admin" | undefined;
  let retired = false;
  let stopListening: (() => void) | undefined;
  const dispose = () => {
    stopListening?.();
    stopListening = undefined;
  };

  function isAuthorized() {
    const roster = queryClient.getQueryState<HouseholdMemberDto[], RosterReadError>(rosterKey);
    rosterKnown ||= roster !== undefined;
    if (!rosterKnown) return true; // Standalone legacy callers can have no roster query.

    // Match the roster hook's refusal latch. A transient failure keeps the last accepted roster.
    const failure = roster?.error;
    if (failure?.authorityWithheld || failure?.status === 401 || failure?.status === 403 || failure?.status === 404) return false;
    const members = roster?.data;
    if (!subject || !Array.isArray(members)) return false;

    const profile = queryClient.getQueryData<{ id: string }>(profileKey);
    profileKnown ||= profile !== undefined;
    if (profileKnown && profile?.id !== subject) return false;

    const role = members.find(member => member?.userId === subject)?.role;
    if (role !== "owner" && role !== "admin") return false;
    if ((inviteRole === "admin" && role !== "owner") || (grantingRole && grantingRole !== role)) return false;
    grantingRole = role;
    return true;
  }

  const retire = () => {
    retired = true;
    dispose();
  };
  const checkAuthority = () => {
    if (!retired && !isAuthorized()) retire();
  };

  checkAuthority();
  if (!retired) {
    // Cache notifications run before the roster observer can commit an updated dialogue.
    const unsubscribeCache = queryClient.getQueryCache().subscribe(({ query: { queryKey } }) => {
      if (queryKey.length === 1 && (queryKey[0] === rosterKey[0] || queryKey[0] === profileKey[0])) checkAuthority();
    });
    const unsubscribeLifetime = subscribeOperationLifetimeRetirement(current => {
      if (current === operation) retire();
    });
    stopListening = () => {
      unsubscribeCache();
      unsubscribeLifetime();
    };
  }

  return {
    dispose,
    assertCurrent() {
      checkAuthority();
      if (retired) throw new InvitationAuthorityChangedError();
    },
  };
}
