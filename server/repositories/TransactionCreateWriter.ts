/**
 * The in-transaction create path for an ordinary (non-transfer) transaction:
 * grant lock, account lock, owner intent, insert, overdraft guard, audit,
 * splits, tags, outbox event and the account balance update.
 *
 * Extracted verbatim from `TransactionRepository.createWithTx` (Rule 2 LOC
 * burn-down). Lock order and every write are unchanged.
 *
 * @module repositories/TransactionCreateWriter
 */

import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { lockCouponPostingAccount } from "../services/grz/couponPaymentAccess";
import { GRZ_COUPON_CASH_DESCRIPTION } from "../services/grz/couponCashDescription";
import {
  transactions,
  accounts,
  transactionSplits,
  transactionCreateOwnerIntents,
  type Transaction,
  type InsertTransaction,
  type Account,
} from "@shared/schema";
import { withTransaction } from "../utils/withTransaction";
import { Money } from "../core/money";
import { ValidationError } from "../utils/errorHandler";
import { businessAuditService } from "../services/BusinessAuditService";
import { assertTransactionWriteDate, latestTransactionWriteDate } from "../services/transaction/writeDateHorizon";
import { lockTransactionCreateGrant, prepareTransactionCreate, type TransactionCreateOptions } from "./TransactionCreateBoundary";
import { tagWriteRepository } from "./TagWriteRepository";
import { buildPostingReceipt } from "./TransactionPostingEffect";
import { outboxEventService, EventTypes } from "../core/events";
import { assertAssetAccountCanApplyDelta, lockAccountForBalanceMutation } from "./TransactionBalanceLock";

export async function createTransactionWithTx(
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
  // Split parents are not flagged excluded. Budget/report readers skip the
  // parent lump with NOT EXISTS(transaction_splits) guards and count the
  // split rows instead, so explicit hide/exclude flags keep their meaning.
  const { splits, ...txnData } = data;
  if (String(txnData.type) === "asset_settlement") throw new ValidationError("Use the confirmed principal settlement workflow");
  if (txnData.type === "transfer" || txnData.transferTransactionId || txnData.transferAccountId || txnData.isTransferIn) {
    throw new ValidationError("Use the paired transfer create workflow");
  }
  let applyInitialTags: ((id: string) => Promise<unknown>) | undefined;
  if (options?.initialImportTagNames?.length) {
    if (txnData.source !== "csv_import" || !options.createActor || options.createActor.householdId !== txnData.householdId) {
      throw new ValidationError("Initial statement tags require an authorized account import");
    }
    applyInitialTags = await tagWriteRepository.prepareImport(tx, txnData.householdId, options.createActor.userId, options.initialImportTagNames);
  }
  const createActor = await lockTransactionCreateGrant(tx, txnData.householdId, options, txnData);
  const coupon = options?.couponPaymentId && await lockCouponPostingAccount(tx, createActor, options.couponPaymentId, txnData);
  if (coupon && !options?.audit) throw new ValidationError("Coupon posting requires its original audit");
  if (coupon) {
    txnData.notes = coupon.notes;
    if (coupon.genericDescription) { txnData.name = GRZ_COUPON_CASH_DESCRIPTION; txnData.originalName = null; txnData.merchantId = null; }
  }
  const lockedAccount = coupon ? coupon.account : await lockAccountForBalanceMutation(tx, txnData.accountId, txnData.householdId);
  await prepareTransactionCreate(tx, lockedAccount, txnData,
    coupon && coupon.genericDescription ? { ...options, merchantAlias: undefined, requestedMerchantId: undefined } : options, createActor);
  // User-selected dates on the signed posting path are checked against the
  // household calendar. System-owned postings use their own admission.
  if (createActor || options?.recurringActor) {
    const latestDate = await latestTransactionWriteDate(tx, txnData.householdId);
    assertTransactionWriteDate(txnData.date, latestDate);
  }
  const receipt = buildPostingReceipt(lockedAccount, txnData, options?.postingMode);
  const delta = new Money(receipt.postedBalanceDelta, receipt.currency);

  const intent = options?.originalOwnerIntent;
  if (txnData.idempotencyKey && intent) {
    txnData.id ??= randomUUID();
    await tx.insert(transactionCreateOwnerIntents).values({
      transactionId: txnData.id, householdId: txnData.householdId, idempotencyKey: txnData.idempotencyKey,
      actorUserId: intent.actorUserId, ownerSelected: intent.selectedOwnerId !== undefined,
      selectedOwnerId: intent.selectedOwnerId ?? null,
      operation: intent.operation ?? "ordinary",
      requestDigest: intent.requestDigest,
    });
  }
  const txnResult = await tx.insert(transactions).values({ ...txnData, ...receipt }).returning();

  // Claim the key before checking spendable funds. A replay can arrive after
  // its own first debit has spent the balance. New overdrafts still roll back.
  assertAssetAccountCanApplyDelta(lockedAccount, delta);
  const txn = txnResult[0];

  if (options?.audit) {
    await businessAuditService.logCreate({
      tx,
      userId: options.audit.userId,
        householdId: txn.isPrivate || lockedAccount.isPrivate || (coupon && coupon.privateAudit) ? null : options.audit.householdId,
      entityId: txn.id,
      entityType: "transaction",
      newValue: {
        accountId: txn.accountId,
        amount: txn.amount,
        currency: txn.currency,
        date: txn.date,
        type: txn.type,
        source: txn.source,
        postedBalanceDelta: txn.postedBalanceDelta,
        postedAccountIsAsset: txn.postedAccountIsAsset,
        postingMode: txn.postingMode,
        isPrivate: txn.isPrivate,
        ownerUserId: txn.ownerUserId,
      },
      ipAddress: options.audit.ipAddress,
      metadata: coupon ? { ...options.audit.metadata, grzCoupon: coupon.receipt } : options.audit.metadata,
    });
  }

  // Insert splits if present
  if (splits && splits.length > 0) {
    await tx.insert(transactionSplits).values(
      splits.map((s) => ({
        transactionId: txn.id,
        amount: s.amount,
        categoryId: s.categoryId,
        merchantId: s.merchantId,
        notes: s.notes,
      })),
    );
  }

  if (applyInitialTags) await applyInitialTags(txn.id);
  if (options?.publishCreatedEvent) {
    await outboxEventService.publish({
      eventType: EventTypes.TRANSACTION_CREATED, aggregateType: "transaction",
      aggregateId: txn.id, householdId: txn.householdId,
      payload: { id: txn.id, type: txn.type, amount: txn.amount, accountId: txn.accountId },
    }, tx);
  }

  // Update account balance using string delta to avoid floating-point drift
  const accountResult = delta.isZero() ? [lockedAccount] : await tx
    .update(accounts)
    .set({
      balance: sql`${accounts.balance} + ${delta.toString()}::numeric`,
      updatedAt: new Date(),
    })
    .where(eq(accounts.id, txnData.accountId))
    .returning();

  return {
    transaction: txn,
    account: accountResult[0],
  };
}
