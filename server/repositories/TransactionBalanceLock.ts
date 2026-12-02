/**
 * Account locks and the overdraft guard for transaction balance mutations.
 *
 * Extracted verbatim from `TransactionRepository.ts` (Rule 2 LOC burn-down).
 * Lock order is unchanged: account rows FOR UPDATE, sorted by id.
 *
 * @module repositories/TransactionBalanceLock
 */

import { eq, and, inArray, isNull } from "drizzle-orm";
import { accounts, type Account } from "@shared/schema";
import type { TransactionType } from "../utils/withTransaction";
import { Money } from "../core/money";
import { NotFoundError, ValidationError } from "../utils/errorHandler";

export async function lockAccountForBalanceMutation(
  tx: TransactionType,
  accountId: string,
  householdId: string,
): Promise<Account> {
  const lockedAccounts = await lockAccountsForBalanceMutation(
    tx,
    [accountId],
    householdId,
  );
  return lockedAccounts.get(accountId.toLowerCase())!;
}

export async function lockAccountsForBalanceMutation(
  tx: TransactionType,
  accountIds: string[],
  householdId: string,
): Promise<Map<string, Account>> {
  const uniqueAccountIds = Array.from(new Set(accountIds)).sort();
  const lockedAccounts = await tx
    .select()
    .from(accounts)
    .where(
      and(
        inArray(accounts.id, uniqueAccountIds),
        eq(accounts.householdId, householdId),
        isNull(accounts.deletedAt),
      ),
    )
    .orderBy(accounts.id)
    .for("update");

  if (lockedAccounts.length !== uniqueAccountIds.length) {
    throw new NotFoundError("Account not found");
  }

  return new Map(lockedAccounts.map((account) => [account.id, account]));
}

export function assertAssetAccountCanApplyDelta(
  account: Account,
  delta: Money,
): void {
  if (!account.isAsset) {
    return;
  }

  // Only a withdrawal can create an overdraft. A deposit into an already
  // negative balance must never be rejected, or the account can no longer
  // be repaired.
  if (!delta.lt(0)) {
    return;
  }

  const finalBalance = new Money(account.balance, account.currency).add(
    delta,
  );
  if (finalBalance.lt(0)) {
    throw new ValidationError("Insufficient funds", [
      {
        field: "amount",
        message: "Asset account balance cannot go below zero",
      },
    ]);
  }
}
