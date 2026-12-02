/**
 * Soft delete of an ordinary transaction with balance reversal.
 *
 * Extracted verbatim from `TransactionRepository.softDelete` (Rule 2 LOC
 * burn-down). Lock order is unchanged: create grant, transaction row FOR
 * UPDATE, then the account; the audit row, goal-link reversal, outbox event and
 * balance reversal stay inside the same transaction.
 *
 * @module repositories/TransactionSoftDelete
 */

import { eq, and, isNull, sql } from "drizzle-orm";
import { assertPrincipalCashDelete } from "../services/grz/principalCashGuard";
import { identifiedCouponCashForAudit } from "../services/grz/couponCashDescription";
import { transactions, accounts } from "@shared/schema";
import { withTransaction } from "../utils/withTransaction";
import { goalAccountAssignmentService } from "../services/GoalAccountAssignmentService";
import { reverseDeletedSourceLinks } from "../services/goal/GoalLinkSourceSync";
import { logger } from "../utils/logger";
import { NotFoundError, ValidationError } from "../utils/errorHandler";
import { businessAuditService } from "../services/BusinessAuditService";
import { lockTransactionCreateGrant } from "./TransactionCreateBoundary";
import { resolvePostingEffect } from "./TransactionPostingEffect";
import { outboxEventService, EventTypes } from "../core/events";
import { visibleTransactionPredicate } from "../core/authz/transaction-visibility";
import { assertAssetAccountCanApplyDelta, lockAccountForBalanceMutation } from "./TransactionBalanceLock";

export interface TransactionDeleteOptions {
  actor?: { householdId: string; userId: string };
  publishDeletedEvent?: boolean;
  /**
   * Rule 9: when provided, a DELETE audit row is written INSIDE the same
   * transaction as the soft-delete + balance reversal, so a caller that
   * bypasses the controller (bulk delete, future service callers) is still
   * audited. `oldValue` should be a snapshot captured before the call.
   */
  audit?: {
    userId: string | null;
    oldValue?: Record<string, unknown>;
    ipAddress?: string;
    metadata?: Record<string, unknown>;
  };
}

/**
 * Soft delete a transaction with balance reversal
 *
 * Locks the transaction row FOR UPDATE inside the transaction (like update())
 * so the reversal is computed from the committed row, never a stale snapshot —
 * a concurrent amount/account edit cannot corrupt the balance.
 */
export async function softDeleteTransaction(
  id: string,
  householdId: string,
  options?: TransactionDeleteOptions,
): Promise<boolean> {
  let accountToSyncAfterCommit: string | undefined;

  const result = await withTransaction(async (tx) => {
    const actor = options?.actor ? await lockTransactionCreateGrant(tx, householdId, { createActor: options.actor }) : undefined;
    const baseConditions = [
      eq(transactions.id, id),
      eq(transactions.householdId, householdId),
      isNull(transactions.deletedAt),
    ];

    const [lockedExisting] = await tx
      .select()
      .from(transactions)
      .where(and(...baseConditions))
      .limit(1)
      .for("update");

    if (!lockedExisting) return false;

    // Same lock order as update(): transaction row first, then account.
    const account = await lockAccountForBalanceMutation(
      tx,
      lockedExisting.accountId,
      householdId,
    );

    if (actor) {
      const [visible] = await tx.select({ id: transactions.id }).from(transactions).where(and(
        eq(transactions.id, id), visibleTransactionPredicate(actor),
      )).limit(1);
      if (!visible) throw new NotFoundError("Transaction not found");
    }
    await assertPrincipalCashDelete(tx, householdId, [lockedExisting]);
    if (lockedExisting.type === "transfer" || lockedExisting.transferTransactionId || lockedExisting.transferAccountId || lockedExisting.isTransferIn) {
      throw new ValidationError("Use the paired transfer delete workflow");
    }
    const { delta } = await resolvePostingEffect(tx, account, lockedExisting);
    assertAssetAccountCanApplyDelta(account, delta.negated());

    // Mark as deleted
    const deleteResult = await tx
      .update(transactions)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(...baseConditions))
      .returning();

    if (deleteResult.length === 0) return false;

    // Rule 9: DELETE audit row atomic with the soft-delete + balance
    // reversal below — a bypassing caller (bulk delete, future callers)
    // still gets an audit row because it lives here, not in the controller.
    if (options?.audit) {
      const privateCouponAudit = await identifiedCouponCashForAudit(tx, id);
      await businessAuditService.logDelete({
        tx,
        userId: options.audit.userId,
        householdId: lockedExisting.isPrivate || account.isPrivate || privateCouponAudit ? null : householdId,
        entityId: id,
        entityType: "transaction",
        oldValue: actor ? { amount: lockedExisting.amount, categoryId: lockedExisting.categoryId, description: lockedExisting.name,
          date: lockedExisting.date, accountId: lockedExisting.accountId } : options.audit.oldValue,
        ipAddress: options.audit.ipAddress,
        metadata: options.audit.metadata,
      });
    }

    // R10.3: a deleted source takes back exactly what it gave each linked goal.
    await reverseDeletedSourceLinks(tx, lockedExisting, {
      userId: options?.audit?.userId ?? options?.actor?.userId ?? null, ipAddress: options?.audit?.ipAddress,
      householdId: lockedExisting.isPrivate || account.isPrivate ? null : householdId, viewer: actor,
    });

    if (options?.publishDeletedEvent) {
      await outboxEventService.publish({ eventType: EventTypes.TRANSACTION_DELETED,
        aggregateType: "transaction", aggregateId: id, householdId, payload: { id } }, tx);
    }

    if (!delta.isZero()) {
      await tx.update(accounts).set({
        balance: sql`${accounts.balance} - ${delta.toString()}::numeric`, updatedAt: new Date(),
      }).where(eq(accounts.id, lockedExisting.accountId));
      accountToSyncAfterCommit = lockedExisting.accountId;
    }
    return true;
  });

  if (result && accountToSyncAfterCommit) {
    try {
      await goalAccountAssignmentService.syncGoalsForAccount(
        accountToSyncAfterCommit,
        "transaction_deleted",
      );
    } catch (error) {
      logger.error("Goal auto-sync failed after transaction delete", {
        accountId: accountToSyncAfterCommit,
        error,
      });
    }
  }

  return result;
}
