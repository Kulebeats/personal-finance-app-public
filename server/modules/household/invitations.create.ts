/**
 * Household invitation create and revoke (AH-05).
 *
 * Each write and its audit row commit in one transaction, so a failed audit
 * leaves nothing behind. Locks are taken in the order resend
 * (invitations.resend.ts) and accept (invitations.accept.ts) use: the
 * household row FOR UPDATE first, then invitation rows.
 *
 * Create: one unaccepted invitation per household and lower-cased address is
 * a database rule (`household_invitations_pending_email_unique`, migration
 * 0064). An expired, never accepted invitation for the address still holds
 * that slot, so it is deleted (and audited) before the insert. Losing a race
 * on the index is a 409.
 *
 * Revoke: the invitation is re-read under its lock, so an acceptance that
 * commits while the revoke waits is refused with 409 instead of deleted.
 *
 * Both re-read the actor's membership under the household lock, as resend
 * does: the controller's role check runs before the lock, so an admin removed
 * or demoted while their request waited would otherwise still write.
 *
 * @module modules/household/invitations.create
 */

import { and, eq, isNull, lte, sql } from "drizzle-orm";
import {
  householdInvitations,
  householdMembers,
  households,
  type HouseholdInvitation,
  type InsertHouseholdInvitation,
} from "@shared/schema";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";
import { businessAuditService } from "../../services/BusinessAuditService";
import { ConflictError, ForbiddenError, NotFoundError } from "../../core/errors";
import { isPostgresError } from "../../utils/postgresError";
import { assertMayGrantRole } from "./ownership.service";

const PENDING_INVITATION_UNIQUE_INDEX = "household_invitations_pending_email_unique";
const ENTITY_TYPE = "household_invitation";

export interface InvitationActor {
  userId: string;
  householdId: string;
  ipAddress?: string;
}

type HouseholdRole = typeof householdMembers.$inferSelect["role"];

export type NewInvitation = Pick<InsertHouseholdInvitation, "email" | "inviteCode" | "expiresAt"> & { role: HouseholdRole };

async function lockHousehold(tx: TransactionType, householdId: string): Promise<void> {
  const [household] = await tx
    .select({ id: households.id })
    .from(households)
    .where(eq(households.id, householdId))
    .for("update")
    .limit(1);
  if (!household) throw new NotFoundError("Household not found");
}

/** The actor's current role, read under the household lock; owners and admins only. */
async function lockManagerRole(tx: TransactionType, actor: InvitationActor, refusal: string): Promise<HouseholdRole> {
  const [member] = await tx
    .select({ role: householdMembers.role })
    .from(householdMembers)
    .where(and(eq(householdMembers.householdId, actor.householdId), eq(householdMembers.userId, actor.userId)))
    .for("update")
    .limit(1);
  if (member?.role !== "owner" && member?.role !== "admin") throw new ForbiddenError(refusal);
  return member.role;
}

async function replaceExpiredInvitations(tx: TransactionType, actor: InvitationActor, email: string): Promise<void> {
  const replaced = await tx
    .delete(householdInvitations)
    .where(and(
      eq(householdInvitations.householdId, actor.householdId),
      sql`lower(${householdInvitations.email}) = lower(${email})`,
      isNull(householdInvitations.acceptedAt),
      lte(householdInvitations.expiresAt, new Date()),
    ))
    .returning();
  for (const expired of replaced) {
    await businessAuditService.logDelete({
      householdId: actor.householdId,
      userId: actor.userId,
      entityType: ENTITY_TYPE,
      entityId: expired.id,
      oldValue: { email: expired.email, role: expired.role, expiresAt: expired.expiresAt.toISOString() },
      metadata: { reason: "expired_invitation_replaced" },
      ipAddress: actor.ipAddress,
      tx,
    });
  }
}

export async function createInvitation(actor: InvitationActor, input: NewInvitation): Promise<HouseholdInvitation> {
  try {
    return await withTransaction(async (tx) => {
      await lockHousehold(tx, actor.householdId);
      const role = await lockManagerRole(tx, actor, "Only owners and admins can invite members");
      assertMayGrantRole(role, input.role);
      await replaceExpiredInvitations(tx, actor, input.email);
      const [invitation] = await tx
        .insert(householdInvitations)
        .values({ ...input, householdId: actor.householdId, invitedBy: actor.userId })
        .returning();
      await businessAuditService.logCreate({
        householdId: actor.householdId,
        userId: actor.userId,
        entityType: ENTITY_TYPE,
        entityId: invitation.id,
        newValue: { email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt.toISOString() },
        ipAddress: actor.ipAddress,
        tx,
      });
      return invitation;
    });
  } catch (error) {
    if (isPostgresError(error, "23505", PENDING_INVITATION_UNIQUE_INDEX)) {
      throw new ConflictError("An invitation for this email is already pending");
    }
    throw error;
  }
}

export async function revokeInvitation(actor: InvitationActor, invitationId: string): Promise<HouseholdInvitation> {
  return await withTransaction(async (tx) => {
    await lockHousehold(tx, actor.householdId);
    await lockManagerRole(tx, actor, "Only owners and admins can cancel invitations");
    const [invitation] = await tx
      .select()
      .from(householdInvitations)
      .where(and(eq(householdInvitations.id, invitationId), eq(householdInvitations.householdId, actor.householdId)))
      .for("update")
      .limit(1);
    if (!invitation) throw new NotFoundError("Invitation not found");
    if (invitation.acceptedAt) {
      throw new ConflictError("Cannot cancel an invitation that has already been accepted");
    }
    await tx.delete(householdInvitations).where(eq(householdInvitations.id, invitation.id));
    await businessAuditService.logDelete({
      householdId: actor.householdId,
      userId: actor.userId,
      entityType: ENTITY_TYPE,
      entityId: invitation.id,
      oldValue: { email: invitation.email, role: invitation.role, invitedBy: invitation.invitedBy },
      ipAddress: actor.ipAddress,
      tx,
    });
    return invitation;
  });
}
