import { and, eq, type SQL } from "drizzle-orm";
import { accounts, type Account } from "@shared/schema";
import { ConflictError, NotFoundError, ValidationError } from "../core/errors";
import type { TransactionType } from "../utils/withTransaction";
import { lockAccountHousehold, lockAccountMembers, requireAccountWriter } from "./AccountCreationGrant";

/** The two fields that decide who can see an account. */
export function changesAccountCustody(data: Partial<Account>): boolean {
  return data.isPrivate !== undefined || data.ownerUserId !== undefined;
}

/**
 * Share-lock the actor's and the (current or new) owner's member rows. The
 * unlocked read only determines which member row to lock when the patch
 * leaves the current owner in place.
 */
async function lockCustodyMembers(
  tx: TransactionType, householdId: string, scope: SQL, data: Partial<Account>, actorUserId?: string,
) {
  const [candidate] = data.ownerUserId === undefined
    ? await tx.select({ ownerUserId: accounts.ownerUserId }).from(accounts).where(scope)
    : [];
  const ownerUserId = data.ownerUserId !== undefined ? data.ownerUserId : candidate?.ownerUserId;
  return { ownerUserId, members: await lockAccountMembers(tx, householdId, actorUserId, ownerUserId) };
}

/**
 * The locked row as the patcher may see it, by the rule of
 * findByIdWithVisibility: not deleted, and not another member's private
 * account. Checked before requireLockedCustodyOwner, so a row that the
 * owner-moving update also hid answers 404, like every hidden account, rather
 * than a 409 that confirms it exists (Codex Astra P2).
 */
export function requireVisibleLockedAccount(
  locked: Pick<Account, "deletedAt" | "isPrivate" | "ownerUserId">, actorUserId: string,
): void {
  if (locked.deletedAt || (locked.isPrivate && locked.ownerUserId !== actorUserId)) {
    throw new NotFoundError("Account not found");
  }
}

/**
 * A patch that keeps the owner locked that owner's member row before the
 * account. Once the account row is locked, that owner must still own it.
 * Otherwise another update moved the owner in between, and locking the new
 * owner's row now, while holding the account, would deadlock with a tag write
 * that holds that row and waits on the account (Codex A12). The patch refuses
 * with 409 instead, and nothing is written.
 */
export function requireLockedCustodyOwner(
  locked: Pick<Account, "ownerUserId">, data: Partial<Account>, ownerUserId: string | null | undefined,
): void {
  if (data.ownerUserId === undefined && locked.ownerUserId !== ownerUserId) {
    throw new ConflictError("Account was modified by another user. Please refresh and try again.");
  }
}

/**
 * The household and member locks a custody patch must take before it locks
 * the account row itself (updateAccountAudited). Writers that lock members FOR
 * UPDATE and then the account (tag writes) would otherwise deadlock with an
 * update that holds the account while it waits on a member row. Returns the
 * owner whose row it locked, for requireLockedCustodyOwner.
 *
 * The household lock stays a key share. Recurring confirmation and processing
 * and budget alert publication share-lock the household and then lock the
 * account; a stronger household lock would make them wait on this patch for
 * nothing, and under the old reader order it deadlocked (Codex A12 follow-up).
 */
export async function lockAccountCustodyMembers(
  tx: TransactionType, householdId: string, accountId: string, data: Partial<Account>, actorUserId: string,
): Promise<string | null | undefined> {
  await lockAccountHousehold(tx, householdId);
  const { ownerUserId } = await lockCustodyMembers(tx, householdId,
    and(eq(accounts.id, accountId), eq(accounts.householdId, householdId))!, data, actorUserId);
  return ownerUserId;
}

/**
 * An admitted signed writer must still have write access when custody changes.
 * Keep the household and both grants locked through the account update, in
 * household → member → account order. updateAccountAudited takes the same
 * locks before its own account lock (lockAccountCustodyMembers) and refuses
 * if the owner moved (requireLockedCustodyOwner), so here they are already
 * held and the account row is never held while this waits.
 */
export async function lockAccountCustody(
  tx: TransactionType, householdId: string, scope: SQL, data: Partial<Account>, actorUserId?: string,
): Promise<Account | undefined> {
  await lockAccountHousehold(tx, householdId);
  const { ownerUserId, members } = await lockCustodyMembers(tx, householdId, scope, data, actorUserId);
  if (actorUserId !== undefined) requireAccountWriter(members, actorUserId);

  const [locked] = await tx.select().from(accounts).where(scope).for("update");
  if (!locked) return;
  requireLockedCustodyOwner(locked, data, ownerUserId);

  const isPrivate = data.isPrivate ?? locked.isPrivate;
  if (isPrivate && !ownerUserId) {
    throw new ValidationError("Private accounts must have an owner", [
      { field: "isPrivate", message: "Choose an owner before making this account private" },
    ]);
  }
  if (ownerUserId && !members.some(member => member.id === ownerUserId.toLowerCase())) {
    throw new ValidationError("Owner must be a household member", [
      { field: "ownerUserId", message: "User is not a member of this household" },
    ]);
  }
  return locked;
}
