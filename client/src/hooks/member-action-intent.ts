import type { HouseholdMemberDto } from "@shared/household-members";
import type { OperationLifetime } from "@/lib/operation-lifetime";

export interface MemberActionIntent {
  actor: HouseholdMemberDto;
  target: HouseholdMemberDto;
  operation: OperationLifetime | null;
  isCurrent: () => boolean;
  retire: () => void;
}

export class MemberActionChangedError extends Error {
  constructor() {
    super("Household membership could not be verified. Review the roster and try again.");
  }
}

export function sameMembership(expected: HouseholdMemberDto, actual: HouseholdMemberDto | undefined) {
  return actual?.userId === expected.userId && actual.role === expected.role && actual.joinedAt === expected.joinedAt;
}

export function rosterAuthorityWithheld(error: (Error & { status?: number; authorityWithheld?: boolean }) | null | undefined) {
  return error?.authorityWithheld === true ||
    error?.status === 401 || error?.status === 403 || error?.status === 404;
}

export function canManageMember(actor: HouseholdMemberDto | undefined, target: HouseholdMemberDto) {
  if (!actor || actor.userId === target.userId || target.role === "owner") return false;
  return actor.role === "owner" || (actor.role === "admin" && target.role !== "admin");
}
