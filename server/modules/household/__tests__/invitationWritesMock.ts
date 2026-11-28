/**
 * Test-only stand-in for invitations.create.ts in the mocked-repository unit
 * suites. The real module locks the household and writes the invitation and
 * its audit rows in one transaction; that is proven against Postgres in
 * ah05.invitation-writes-atomic.realdb.integration.test.ts. Here it delegates
 * to the suites' repository and audit mocks so their HTTP assertions hold.
 */
import type { Mock } from "vitest";
import { ConflictError, NotFoundError } from "../../../core/errors";
import type { InvitationActor, NewInvitation } from "../invitations.create";

interface RepositoryMocks {
  createInvitation: Mock;
  findInvitationById?: Mock;
  deleteInvitation?: Mock;
}

interface AuditMocks {
  logCreate: Mock;
  logDelete: Mock;
}

export function delegateInvitationWrites(repository: RepositoryMocks, audit: AuditMocks) {
  return {
    async createInvitation(actor: InvitationActor, input: NewInvitation) {
      const invitation = await repository.createInvitation({
        ...input, householdId: actor.householdId, invitedBy: actor.userId,
      });
      await audit.logCreate({
        householdId: actor.householdId, userId: actor.userId, entityType: "household_invitation",
        entityId: invitation.id, newValue: { email: input.email, role: input.role },
      });
      return invitation;
    },
    async revokeInvitation(actor: InvitationActor, invitationId: string) {
      const invitation = await repository.findInvitationById?.(invitationId, actor.householdId);
      if (!invitation) throw new NotFoundError("Invitation not found");
      if (invitation.acceptedAt) {
        throw new ConflictError("Cannot cancel an invitation that has already been accepted");
      }
      await repository.deleteInvitation?.(invitationId, actor.householdId);
      await audit.logDelete({
        householdId: actor.householdId, userId: actor.userId, entityType: "household_invitation",
        entityId: invitationId, oldValue: { email: invitation.email, role: invitation.role },
      });
      return invitation;
    },
  };
}
