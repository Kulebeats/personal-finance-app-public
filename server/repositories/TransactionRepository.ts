/**
 * Transaction Repository
 *
 * Core CRUD operations for transactions.
 * Query, transfer, and count operations are in separate files.
 *
 * Split modules:
 * - TransactionQueryRepository: findByHousehold, findByHouseholdWithVisibility
 * - TransactionTransferRepository: createTransfer, findTransferPair
 * - TransactionCountRepository: countByHousehold, countByHouseholdWithVisibility
 *
 * @module repositories/TransactionRepository
 */

import { eq, and, isNull, getTableColumns } from "drizzle-orm";
import { couponCashDescriptionFields } from "../services/grz/couponCashDescription";
import { transferCounterpartFields } from "../core/authz/transfer-counterpart";
import { db } from "../db";
import {
  transactions,
  accounts,
  type Transaction,
  type TransactionSplit,
  type InsertTransaction,
  type Account,
} from "@shared/schema";
import {
  withTransaction,
  type TransactionType,
} from "../utils/withTransaction";
import { withRecurringParentForCreate } from "../services/recurring/withWritableRecurringRule";
import { Money } from "../core/money";
import { goalAccountAssignmentService } from "../services/GoalAccountAssignmentService";
import { logger } from "../utils/logger";
import { TransactionRepositoryDelegates } from "./TransactionRepository.delegates";
import { ValidationError } from "../utils/errorHandler";
import type { TransactionCreateOptions } from "./TransactionCreateBoundary";

import { nextTransactionVersion, writeTransactionUpdate, type TransactionUpdateOptions } from "./TransactionUpdateWriter";
import { applyTransactionSplitUpdate, type TransactionUpdateData } from "./TransactionSplitUpdate";

import { visibleTransactionPredicate } from "../core/authz/transaction-visibility";
import { assertAssetAccountCanApplyDelta, lockAccountForBalanceMutation, lockAccountsForBalanceMutation } from "./TransactionBalanceLock";
import { createTransactionWithTx } from "./TransactionCreateWriter";
import { softDeleteTransaction, type TransactionDeleteOptions } from "./TransactionSoftDelete";

export type { TransactionUpdateData } from "./TransactionSplitUpdate";
export type { TransactionCreateOptions } from "./TransactionCreateBoundary";

// Re-export from split modules for backwards compatibility
export {
  TransactionQueryRepository,
  transactionQueryRepository,
} from "./TransactionQueryRepository";
export {
  TransactionTransferRepository,
  transactionTransferRepository,
} from "./TransactionTransferRepository";
export {
  TransactionCountRepository,
  transactionCountRepository,
} from "./TransactionCountRepository";

// Extended transaction type with denormalized names
export interface TransactionWithNames extends Transaction {
  summaryRate?: string | null;
  tagCount?: number;
  splits?: Pick<TransactionSplit, "id" | "amount" | "categoryId" | "merchantId" | "notes" | "displayOrder">[];
  merchantName?: string | null;
  merchantLogoUrl?: string | null;
  categoryName?: string | null;
  accountName?: string | null;
}

export type { TransactionDeleteOptions } from "./TransactionSoftDelete";

/**
 * TransactionRepository
 *
 * Provides typed query builders for transaction operations.
 * Implements Phase 1 requirements per Canonical Invariants:
 * - Household-scoped queries
 * - Privacy/visibility filtering
 * - Soft delete with balance reversal
 * - Idempotency key deduplication
 * - Transfer pair management
 * - Balance delta calculations
 */
export class TransactionRepository extends TransactionRepositoryDelegates {
  /**
   * FIX DATA-ACCOUNT-001: Calculate balance delta using Money for precision
   * Per Canonical Invariant 3:
   * - income: +amount
   * - expense: -amount
   * - transfer: +amount if is_transfer_in, else -amount
   * - balance_adjustment: +amount if is_balance_adjustment_increase, else -amount
   *
   * Returns Money object to preserve precision through calculation
   */
  calculateBalanceDelta(
    type: string,
    amount: Money,
    isTransferIn?: boolean,
    isBalanceAdjustmentIncrease?: boolean,
  ): Money {
    switch (type) {
      case "income":
        return amount;
      case "expense":
        return amount.negated();
      case "transfer":
        return isTransferIn ? amount : amount.negated();
      case "balance_adjustment":
        return isBalanceAdjustmentIncrease ? amount : amount.negated();
      default:
        return Money.zero(amount.currency);
    }
  }

  /**
   * Find transaction by ID within a household
   */
  async findById(
    id: string,
    householdId: string,
    tx?: TransactionType,
  ): Promise<Transaction | undefined> {
    const result = await (tx ?? db)
      .select()
      .from(transactions)
      .where(
        and(
          eq(transactions.id, id),
          eq(transactions.householdId, householdId),
          isNull(transactions.deletedAt),
        ),
      )
      .limit(1);
    return result[0];
  }

  /**
   * Find transaction with visibility check
   * Per Canonical Invariant 1.3: Checks both transaction AND account visibility
   */
  async findByIdWithVisibility(
    id: string,
    householdId: string,
    userId: string,
    projectCashDescription = false,
  ): Promise<Transaction | undefined> {
    if (projectCashDescription) {
      const actor = { householdId, userId, role: "member" as const };
      const [row] = await db.select({ ...getTableColumns(transactions), ...couponCashDescriptionFields(), ...transferCounterpartFields(actor) })
        .from(transactions).where(and(eq(transactions.id, id), visibleTransactionPredicate(actor))).limit(1);
      return row;
    }
    const txn = await this.findById(id, householdId);
    if (!txn) return undefined;

    // Check transaction visibility
    if (txn.isPrivate && txn.ownerUserId !== userId) {
      return undefined;
    }

    // Check account visibility
    const account = await db
      .select({
        isPrivate: accounts.isPrivate,
        ownerUserId: accounts.ownerUserId,
      })
      .from(accounts)
      .where(eq(accounts.id, txn.accountId))
      .limit(1);

    if (account.length === 0) return undefined;

    const accountVisible =
      !account[0].isPrivate || account[0].ownerUserId === userId;
    if (!accountVisible) {
      return undefined;
    }

    return txn;
  }

  /**
   * Find transaction by idempotency key (for duplicate detection)
   */
  async findByIdempotencyKey(
    key: string,
    householdId: string,
  ): Promise<Transaction | undefined> {
    const result = await db
      .select()
      .from(transactions)
      .where(
        and(
          eq(transactions.idempotencyKey, key),
          eq(transactions.householdId, householdId),
        ),
      )
      .limit(1);
    return result[0];
  }

  /**
   * Create a transaction and update account balance atomically
   */
  async create(
    data: InsertTransaction & {
      splits?: {
        amount: string;
        categoryId?: string | null;
        merchantId?: string | null;
        notes?: string | null;
      }[];
    },
    options?: TransactionCreateOptions,
  ): Promise<{ transaction: Transaction; account: Account }> {
    const result = await withRecurringParentForCreate(data, options?.recurringActor, tx =>
      createTransactionWithTx(tx, data, options), options?.accountImportTransaction);

    if (result.transaction.postingMode === "history_only") return result;
    try {
      await goalAccountAssignmentService.syncGoalsForAccount(
        data.accountId,
        "transaction_created",
      );
    } catch (error) {
      logger.error("Goal auto-sync failed after transaction create", {
        accountId: data.accountId,
        error,
      });
    }

    return result;
  }

  async createWithinTransaction(
    tx: Parameters<Parameters<typeof withTransaction>[0]>[0],
    data: InsertTransaction & {
      splits?: {
        amount: string;
        categoryId?: string | null;
        merchantId?: string | null;
        notes?: string | null;
      }[];
    },
    options?: TransactionCreateOptions,
  ): Promise<{ transaction: Transaction; account: Account }> {
    return createTransactionWithTx(tx, data, options);
  }

  /**
   * Update a transaction with balance recalculation
   */
  async update(
    id: string,
    householdId: string,
    data: TransactionUpdateData,
    expectedUpdatedAt?: Date,
    externalTx?: TransactionType,
    options?: TransactionUpdateOptions,
  ): Promise<{ transaction?: Transaction; conflict: boolean }> {
    const accountsToSyncAfterCommit = new Set<string>();

    const operation = (tx: TransactionType) => writeTransactionUpdate(
      tx, id, householdId, data, expectedUpdatedAt, {
        callerOwnsTransaction: externalTx !== undefined,
        lockAccounts: lockAccountsForBalanceMutation,
        assertDelta: assertAssetAccountCanApplyDelta,
        accountsToSyncAfterCommit,
      }, options,
    );
    const result = externalTx
      ? await operation(externalTx)
      : await withTransaction(operation);

    if (result.transaction && accountsToSyncAfterCommit.size > 0) {
      try {
        await Promise.all(
          Array.from(accountsToSyncAfterCommit).map((accountId) =>
            goalAccountAssignmentService.syncGoalsForAccount(
              accountId,
              "transaction_updated",
            ),
          ),
        );
      } catch (error) {
        logger.error("Goal auto-sync failed after transaction update", {
          accountIds: Array.from(accountsToSyncAfterCommit),
          error,
        });
      }
    }

    return result;
  }

  /**
   * Soft delete a transaction with balance reversal.
   * Delegates to `TransactionSoftDelete` (transaction row FOR UPDATE, then the
   * account; audit, goal-link reversal and balance reversal in one transaction).
   */
  async softDelete(
    id: string,
    householdId: string,
    options?: TransactionDeleteOptions,
  ): Promise<boolean> {
    return softDeleteTransaction(id, householdId, options);
  }

  /**
   * FIX INT-RULES-001: Add splits to an existing transaction
   * Used by rule engine to persist rule-generated splits
   */
  async addSplits(
    transactionId: string,
    householdId: string,
    splits: Array<{
      amount: string;
      categoryId?: string | null;
      merchantId?: string | null;
      notes?: string | null;
      displayOrder?: number;
    }>,
    externalTx?: TransactionType,
  ): Promise<void> {
    // SCP-334: when an external transaction is provided, run within it so the
    // whole rule-apply is atomic; otherwise open our own transaction.
    const operation = async (tx: TransactionType) => {
      // Verify transaction exists and belongs to household
      const [txn] = await tx
        .select()
        .from(transactions)
        .where(
          and(
            eq(transactions.id, transactionId),
            eq(transactions.householdId, householdId),
            isNull(transactions.deletedAt),
          ),
        )
        .limit(1)
        .for("update");

      if (!txn) {
        throw new Error(
          "Transaction not found or does not belong to household",
        );
      }

      if (splits.length > 0) {
        const account = await lockAccountForBalanceMutation(tx, txn.accountId, householdId);
        if (!txn.currency || account.currency !== txn.currency) {
          throw new ValidationError("Split currency must match the locked account denomination", [
            { field: "currency", message: "Reconcile the source denomination before replacing splits" },
          ]);
        }
      }
      const replacement = await applyTransactionSplitUpdate(tx, txn, { splits }, { allowEmpty: true });
      if (replacement.changed || (replacement.parentCategoryId !== undefined && replacement.parentCategoryId !== txn.categoryId)) {
        await tx.update(transactions).set({
          ...(replacement.parentCategoryId !== undefined ? { categoryId: replacement.parentCategoryId } : {}),
          updatedAt: nextTransactionVersion(txn.updatedAt),
        })
          .where(eq(transactions.id, transactionId));
      }
    };

    if (externalTx) {
      await operation(externalTx);
      return;
    }
    return withTransaction(operation);
  }
}

// Export singleton instance
export const transactionRepository = new TransactionRepository();
