/**
 * Account Audited Writes
 *
 * NEW-32 / FIN-13: an account update, settings change or delete and its one
 * audit row commit in the same transaction. A failed audit insert rolls the
 * write back, so a regulated write never commits unlogged. The before-state is
 * read under the row lock the write holds.
 *
 * @module services/account/AccountAuditedWrites
 */

import type { Account } from "@shared/schema";
import { accountRepository } from "../../repositories/AccountRepository";
import { lockAccountHousehold } from "../../repositories/AccountCreationGrant";
import { changesAccountCustody, lockAccountCustodyMembers, requireLockedCustodyOwner, requireVisibleLockedAccount } from "../../repositories/AccountCustodyGuard";
import { NotFoundError } from "../../utils/errorHandler";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";
import { businessAuditService } from "../BusinessAuditService";
import { AccountImportService } from "./AccountImportService";

type AccountSettings = { isHidden?: boolean; excludeFromNetWorth?: boolean; hideTransactions?: boolean };

/** A private account's audit row is owner-only (no household), as on create. */
function auditHousehold(householdId: string, ...rows: Account[]): string | null {
  return rows.some(row => row.isPrivate) ? null : householdId;
}

// C3-16: an opening-basis edit moves initialBalance with balance, so both are
// recorded. Rows written before this carry no initialBalance: read it as unknown.
const profile = (row: Account) => ({
  name: row.name, type: row.type, initialBalance: row.initialBalance, balance: row.balance, currency: row.currency,
  isArchived: row.isArchived,
  isPrivate: row.isPrivate, ownerUserId: row.ownerUserId, institution: row.institution, notes: row.notes,
});
const visibility = (row: Account) => ({
  isHidden: row.isHidden, excludeFromNetWorth: row.excludeFromNetWorth, hideTransactions: row.hideTransactions,
});

export class AccountAuditedWriteService extends AccountImportService {
  /**
   * Household key share first (the audit FK takes the same), then the account
   * row. A custody patch locks the actor's and owner's member rows in between
   * (lockAccountCustodyMembers). Under the account lock it answers 404 if the
   * row is now hidden from the actor (requireVisibleLockedAccount), and 409 if
   * the owner moved before the lock (requireLockedCustodyOwner).
   */
  private async lockBefore(tx: TransactionType, id: string, householdId: string,
    custody?: { data: Partial<Account>; userId: string }): Promise<Account> {
    if (!custody || !changesAccountCustody(custody.data)) {
      await lockAccountHousehold(tx, householdId);
      return this.lockAccountForAudit(tx, id, householdId);
    }
    const ownerUserId = await lockAccountCustodyMembers(tx, householdId, id, custody.data, custody.userId);
    const before = await this.lockAccountForAudit(tx, id, householdId);
    requireVisibleLockedAccount(before, custody.userId);
    requireLockedCustodyOwner(before, custody.data, ownerUserId);
    return before;
  }

  private async lockAccountForAudit(tx: TransactionType, id: string, householdId: string): Promise<Account> {
    const before = await accountRepository.lockForAudit(tx, id, householdId);
    if (!before) throw new NotFoundError("Account not found");
    return before;
  }

  async updateAccountAudited(id: string, data: Partial<Account>, householdId: string, userId: string,
    expectedUpdatedAt?: string, ipAddress?: string): Promise<Account> {
    return withTransaction(async (tx) => {
      // Household -> members -> account, the order the other writers use. The
      // audit insert key-shares the household, and member removal locks it FOR
      // UPDATE before the account; a custody change share-locks the actor's and
      // owner's member rows, which a tag write locks FOR UPDATE before the
      // account. Taking the account first deadlocked with both. If another
      // update moved the owner between the patch's owner read and its account
      // lock, the patch refuses rather than lock the new owner's row under the
      // account (Codex A12). The household stays a key share, which the SHARE
      // readers (recurring, budget alerts) do not conflict with. The grants are
      // still re-checked under those locks inside updateAccount
      // (lockAccountCustody), after the route's admission (A-59).
      const before = await this.lockBefore(tx, id, householdId, { data, userId });
      const account = await this.updateAccount(id, data, householdId, userId, expectedUpdatedAt, tx);
      await businessAuditService.logUpdate({
        tx, userId, householdId: auditHousehold(householdId, before, account), entityId: id, entityType: "account",
        oldValue: profile(before), newValue: profile(account), ipAddress,
      });
      return account;
    });
  }

  async updateAccountSettingsAudited(id: string, settings: AccountSettings, householdId: string, userId: string,
    ipAddress?: string): Promise<Account> {
    return withTransaction(async (tx) => {
      const before = await this.lockBefore(tx, id, householdId);
      const account = await this.updateAccountSettings(id, settings, householdId, userId, tx);
      await businessAuditService.logUpdate({
        tx, userId, householdId: auditHousehold(householdId, before, account), entityId: id, entityType: "account",
        oldValue: visibility(before), newValue: visibility(account), ipAddress, metadata: { operation: "updateSettings" },
      });
      return account;
    });
  }

  async deleteAccountAudited(id: string, householdId: string, userId: string, ipAddress?: string): Promise<void> {
    await withTransaction(async (tx) => {
      const before = await this.lockBefore(tx, id, householdId);
      await this.deleteAccount(id, householdId, userId, tx);
      await businessAuditService.logDelete({
        tx, userId, householdId: auditHousehold(householdId, before), entityId: id, entityType: "account",
        oldValue: { name: before.name, type: before.type, initialBalance: before.initialBalance, balance: before.balance,
          currency: before.currency, isArchived: before.isArchived },
        ipAddress,
      });
    });
  }
}
