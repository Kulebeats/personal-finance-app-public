import { and, eq, type SQL } from "drizzle-orm";
import { accounts, type Account } from "@shared/schema";
import { ConflictError, ValidationError } from "../core/errors";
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
 * A custody change holds the household FOR NO KEY UPDATE from before its first
 * owner read (Codex A12). With only a key share, another custody change could
 * move the owner between that read and the account lock; the re-read under the
 * account lock would then wait on the new owner's member row, which a tag write
 * holds while it waits on the account: 40P01.
 */
const CUSTODY_HOUSEHOLD_LOCK = "no key update";

/**
 * The household and member locks a custody patch must take before it locks
 * the account row itself (updateAccountAudited). Writers that lock members FOR
 * UPDATE and then the account (tag writes) would otherwise deadlock with an
 * update that holds the account while it waits on a member row.
 */
export async function lockAccountCustodyMembers(
  tx: TransactionType, householdId: string, accountId: string, data: Partial<Account>, actorUserId: string,
): Promise<void> {
  await lockAccountHousehold(tx, householdId, CUSTODY_HOUSEHOLD_LOCK);
  await lockCustodyMembers(tx, householdId,
    and(eq(accounts.id, accountId), eq(accounts.householdId, householdId))!, data, actorUserId);
}

/**
 * An admitted signed writer must still have write access when custody changes.
 * Keep the household and both grants locked through the account update, in
 * household → member → account order. updateAccountAudited takes the same
 * locks before its own account lock (lockAccountCustodyMembers), so here they
 * are already held and the account row is never held while this waits.
 */
export async function lockAccountCustody(
  tx: TransactionType, householdId: string, scope: SQL, data: Partial<Account>, actorUserId?: string,
): Promise<Account | undefined> {
  await lockAccountHousehold(tx, householdId, CUSTODY_HOUSEHOLD_LOCK);
  const { ownerUserId, members } = await lockCustodyMembers(tx, householdId, scope, data, actorUserId);
  if (actorUserId !== undefined) requireAccountWriter(members, actorUserId);

  const [locked] = await tx.select().from(accounts).where(scope).for("update");
  if (!locked) return;
  if (data.ownerUserId === undefined && locked.ownerUserId !== ownerUserId) {
    throw new ConflictError("Account was modified by another user. Please refresh and try again.");
  }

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
