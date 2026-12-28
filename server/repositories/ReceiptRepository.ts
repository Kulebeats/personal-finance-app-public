import { isDeepStrictEqual } from "node:util";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { db } from "../db";
import { withTransaction, type TransactionType } from "../utils/withTransaction";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../utils/errorHandler";
import { visibleReceiptPredicate } from "../core/authz/receipt-visibility";
import { businessAuditService } from "../services/BusinessAuditService";
import { lockTransactionCreateGrant } from "./TransactionCreateBoundary";
import { assertJobRunCurrent } from "../core/scheduling/jobRunFence";
import type { HouseholdContext } from "../middleware/householdGuard";
import {
  accounts,
  householdMembers,
  households,
  pendingReceipts,
  receiptConversionRecords,
  transactions,
  userPreferences,
  users,
  type OcrExtractedData,
  type PendingReceipt,
} from "@shared/schema";
import { lockAutomaticReceiptConsent, readAutomaticReceiptTerms, sameReceiptOcr,
  type AutomaticReceiptTerms, type AutomaticTotal, type StoredReceiptOcr } from "../services/receipt/automation";

type CreatePendingReceiptInput = {
  id?: string;
  householdId: string;
  uploadedBy: string;
  filename: string;
  originalFilename: string;
  mimeType: string;
  size: number;
  storagePath: string;
  thumbnailPath?: string;
  ocrStatus?: string;
  matchStatus?: string;
  idempotencyKey?: string;
  imageHash?: string;
  nextMatchAt?: Date;
};

type UpdatePendingReceiptInput = Partial<{
  ocrStatus: string;
  ocrData: OcrExtractedData | null;
  ocrConfidence: string;
  ocrProcessedAt: Date;
  ocrErrorMessage: string;
  matchStatus: string;
  matchedTransactionId: string;
  matchAttempts: number;
  lastMatchAttempt: Date;
  nextMatchAt: Date;
}>;

const unmatchedReceiptFields = [
  "matchStatus", "ocrErrorMessage", "matchAttempts", "lastMatchAttempt", "nextMatchAt",
] as const;

type UnmatchedReceiptField = typeof unmatchedReceiptFields[number];
type UnmatchedReceiptUpdate = Pick<UpdatePendingReceiptInput, UnmatchedReceiptField>;
type ExplicitRetryAudit = {
  observed: Pick<PendingReceipt, UnmatchedReceiptField | "ocrData">;
  ipAddress?: string;
};

/** Audit FK order. Ownership transfer locks the household before membership. */
export async function lockReceiptHousehold(tx: TransactionType, householdId: string): Promise<void> {
  const [household] = await tx.select({ id: households.id }).from(households)
    .where(eq(households.id, householdId)).for("share");
  if (!household) throw new NotFoundError("Receipt not found");
}

async function lockReceiptWriter(tx: TransactionType, householdId: string, userId: string): Promise<HouseholdContext | undefined> {
  try {
    await lockReceiptHousehold(tx, householdId);
    return await lockTransactionCreateGrant(tx, householdId, { createActor: { householdId, userId } });
  } catch (error: unknown) {
    if (error instanceof ForbiddenError || error instanceof NotFoundError) return undefined;
    throw error;
  }
}

export class ReceiptRepository {
  async create(data: CreatePendingReceiptInput, executor: Pick<typeof db, "insert"> = db): Promise<PendingReceipt> {
    const result = await executor
      .insert(pendingReceipts)
      .values({
        ...data,
        ocrStatus: data.ocrStatus ?? "pending",
        matchStatus: data.matchStatus ?? "pending",
      })
      .returning();
    return result[0];
  }

  async findById(id: string): Promise<PendingReceipt | undefined> {
    const result = await db
      .select()
      .from(pendingReceipts)
      .where(eq(pendingReceipts.id, id))
      .limit(1);
    return result[0];
  }

  async update(
    id: string,
    data: UpdatePendingReceiptInput
  ): Promise<PendingReceipt | undefined> {
    const result = await db
      .update(pendingReceipts)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(pendingReceipts.id, id))
      .returning();
    return result[0];
  }

  async updateUnmatchedReceipt(
    id: string, householdId: string,
    data: UnmatchedReceiptUpdate,
    actorUserId?: string,
    explicitRetry?: ExplicitRetryAudit,
    observedOcr?: PendingReceipt,
  ): Promise<void> {
    const write = (executor: TransactionType) => executor.update(pendingReceipts).set({ ...data, updatedAt: new Date() }).where(and(
      eq(pendingReceipts.id, id), eq(pendingReceipts.householdId, householdId),
      ne(pendingReceipts.matchStatus, "matched"), isNull(pendingReceipts.matchedTransactionId),
      observedOcr ? sql`${pendingReceipts.ocrData} IS NOT DISTINCT FROM ${JSON.stringify(observedOcr.ocrData)}::jsonb` : undefined,
      notExists(executor.select({ id: receiptConversionRecords.receiptId }).from(receiptConversionRecords)
        .where(eq(receiptConversionRecords.receiptId, pendingReceipts.id))),
    ));
    if (!actorUserId) {
      await withTransaction(async tx => {
        await assertJobRunCurrent(tx);
        await write(tx);
      });
      return;
    }
    await withTransaction(async tx => {
      const actor = await lockReceiptWriter(tx, householdId, actorUserId);
      if (!actor) return;
      if (!explicitRetry) {
        await write(tx);
        return;
      }

      const before = await this.lockVisibleReceiptForWrite(tx, actor, id);
      if (!before || before.matchStatus === "matched" || before.matchedTransactionId) return;

      // Scoring took place before the lock. A newer OCR result or attempt must
      // keep its state if this request finishes late.
      const { observed } = explicitRetry;
      if (!isDeepStrictEqual(before.ocrData, observed.ocrData) ||
        unmatchedReceiptFields.some(field => !isDeepStrictEqual(before[field], observed[field]))) return;

      const changed = unmatchedReceiptFields.some(field =>
        data[field] !== undefined && !isDeepStrictEqual(before[field], data[field]));
      if (!changed) return;

      const [after] = await write(tx).returning({
        matchStatus: pendingReceipts.matchStatus,
        matchAttempts: pendingReceipts.matchAttempts,
      });
      if (!after) return;

      await businessAuditService.logUpdate({
        tx, householdId: actor.householdId, userId: actor.userId, entityType: "receipt",
        entityId: id, ipAddress: explicitRetry.ipAddress,
        oldValue: { matchStatus: before.matchStatus, matchAttempts: before.matchAttempts },
        newValue: after,
        metadata: { operation: "retryMatch" },
      });
    });
  }

  /**
   * R6-08: delete a receipt the caller can read, checked before the matched
   * and conversion refusals, so a hidden receipt reads as missing (undefined)
   * like an unknown id. Returns the deleted row for its file cleanup.
   */
  async deleteVisible(
    actor: HouseholdContext,
    id: string,
    onDelete?: (tx: TransactionType, receipt: PendingReceipt) => Promise<void>,
  ): Promise<PendingReceipt | undefined> {
    return withTransaction(async tx => {
      const current = await lockReceiptWriter(tx, actor.householdId, actor.userId);
      if (!current) return undefined;
      const receipt = await this.lockVisibleReceiptForWrite(tx, current, id);
      if (!receipt) return undefined;
      if (receipt.matchStatus === "matched") {
        throw new ValidationError("Cannot delete matched receipt. Delete the transaction attachment instead.");
      }
      const [conversion] = await tx.select({ id: receiptConversionRecords.receiptId })
        .from(receiptConversionRecords).where(eq(receiptConversionRecords.receiptId, id));
      if (conversion) throw new ConflictError("Receipt is already linked");
      await tx.delete(pendingReceipts).where(eq(pendingReceipts.id, id));
      await onDelete?.(tx, receipt);
      return receipt;
    });
  }

  /** Distinguish a fresh household key from an existing receipt without revealing a hidden ID. */
  async findUploadReplay(
    idempotencyKey: string,
    actor: HouseholdContext,
  ): Promise<{ receiptId: string | null } | undefined> {
    const result = await db
      .select({ receiptId: sql<string | null>`case when ${visibleReceiptPredicate(actor)} then ${pendingReceipts.id} end` })
      .from(pendingReceipts)
      .where(
        and(
          eq(pendingReceipts.idempotencyKey, idempotencyKey),
          eq(pendingReceipts.householdId, actor.householdId),
        )
      )
      .limit(1);
    return result[0];
  }

  /**
   * A-38: duplicate detection sees only receipts the uploader may read, so a
   * duplicate answer never carries the id of a hidden receipt.
   */
  async findVisibleByImageHash(
    actor: HouseholdContext,
    imageHash: string
  ): Promise<PendingReceipt | undefined> {
    const result = await db
      .select()
      .from(pendingReceipts)
      .where(and(visibleReceiptPredicate(actor), eq(pendingReceipts.imageHash, imageHash)))
      .limit(1);
    return result[0];
  }

  /**
   * After the caller holds current write authority, lock the receipt and
   * its linked transaction and account. Check visibility after all waits.
   */
  async lockVisibleReceiptForWrite(tx: TransactionType, actor: HouseholdContext, id: string): Promise<PendingReceipt | undefined> {
    const [receipt] = await tx.select().from(pendingReceipts)
      .where(and(eq(pendingReceipts.id, id), eq(pendingReceipts.householdId, actor.householdId)))
      .for("update").limit(1);
    if (!receipt) return undefined;
    if (receipt.matchedTransactionId) {
      const [linked] = await tx.select({ accountId: transactions.accountId }).from(transactions).where(and(
        eq(transactions.id, receipt.matchedTransactionId), eq(transactions.householdId, actor.householdId),
      )).for("share");
      if (!linked) return undefined;
      const [account] = await tx.select({ id: accounts.id }).from(accounts).where(and(
        eq(accounts.id, linked.accountId), eq(accounts.householdId, actor.householdId),
      )).for("share");
      if (!account) return undefined;
    }
    const [visible] = await tx.select({ id: pendingReceipts.id }).from(pendingReceipts)
      .where(and(eq(pendingReceipts.id, id), visibleReceiptPredicate(actor)));
    return visible ? receipt : undefined;
  }

  async updateVisibleOcrResults(
    actor: HouseholdContext,
    id: string,
    data: Pick<UpdatePendingReceiptInput, "ocrStatus" | "ocrData" | "ocrConfidence" | "ocrProcessedAt">,
    onWrite?: (tx: TransactionType) => Promise<void>,
    automaticTotal?: AutomaticTotal,
  ): Promise<boolean> {
    return withTransaction(async (tx) => {
      const current = await lockReceiptWriter(tx, actor.householdId, actor.userId);
      if (!current) return false;
      const receipt = await this.lockVisibleReceiptForWrite(tx, current, id);
      if (!receipt) return false;
      const consent = automaticTotal && receipt.uploadedBy === actor.userId &&
        await lockAutomaticReceiptConsent(tx, actor.userId, automaticTotal.confidence);
      const ocrData: StoredReceiptOcr | null | undefined = data.ocrData && {
        ...data.ocrData, verifiedAutomaticTotal: consent ? automaticTotal : undefined,
      };
      await tx.update(pendingReceipts).set({ ...data, ocrData, updatedAt: new Date() }).where(eq(pendingReceipts.id, id));
      await onWrite?.(tx);
      return true;
    });
  }

  async findForSignedMatch(id: string, householdId: string, userId: string): Promise<PendingReceipt | undefined> {
    return withTransaction(async tx => {
      const current = await lockReceiptWriter(tx, householdId, userId);
      if (!current) return undefined;
      const [receipt] = await tx.select().from(pendingReceipts)
        .where(and(eq(pendingReceipts.id, id), visibleReceiptPredicate(current))).limit(1);
      return receipt;
    });
  }

  async canCreateAfterOcr(observed: PendingReceipt, userId: string): Promise<boolean> {
    return withTransaction(async tx => {
      const actor = await lockReceiptWriter(tx, observed.householdId, userId);
      if (!actor) return false;
      const locked = await this.lockVisibleReceiptForWrite(tx, actor, observed.id);
      if (!locked || locked.matchedTransactionId || locked.matchStatus === "matched" || !sameReceiptOcr(observed, locked)) return false;
      const terms = readAutomaticReceiptTerms(locked, userId);
      if (!terms || !locked.ocrData?.merchantName || !await lockAutomaticReceiptConsent(tx, userId, terms.confidence)) return false;
      const [conversion] = await tx.select({ id: receiptConversionRecords.receiptId }).from(receiptConversionRecords)
        .where(eq(receiptConversionRecords.receiptId, locked.id));
      if (conversion) return false;
      return (await this.findTransactionsForMatch(locked.householdId, userId, { automaticTerms: terms }, tx)).length === 0;
    });
  }

  /** Rule 11: the page and its count share one visibility predicate. */
  async findPendingReceipts(
    actor: HouseholdContext,
    filters?: { status?: string; search?: string; limit?: number; offset?: number }
  ): Promise<{ receipts: PendingReceipt[]; total: number }> {
    const whereConditions = [visibleReceiptPredicate(actor)];
    if (filters?.status) {
      whereConditions.push(eq(pendingReceipts.matchStatus, filters.status));
    }
    if (filters?.search) {
      const searchTerm = `%${filters.search.toLowerCase()}%`;
      whereConditions.push(
        or(
          ilike(pendingReceipts.originalFilename, searchTerm),
          sql`LOWER(${pendingReceipts.ocrData}->>'merchantName') LIKE ${searchTerm}`
        )!
      );
    }

    const [receipts, totalResult] = await Promise.all([
      db
        .select()
        .from(pendingReceipts)
        .where(and(...whereConditions))
        .orderBy(desc(pendingReceipts.createdAt), desc(pendingReceipts.id))
        .limit(filters?.limit ?? 50)
        .offset(filters?.offset ?? 0),
      db
        .select({ count: sql<number>`count(*)` })
        .from(pendingReceipts)
        .where(and(...whereConditions)),
    ]);

    return { receipts, total: Number(totalResult[0]?.count ?? 0) };
  }

  /**
   * Filter before the limit so held uploads and consent withdrawals cannot
   * occupy every queue slot. The link still rechecks all terms under locks.
   */
  async findForMatching(limit: number = 50): Promise<PendingReceipt[]> {
    const proof = sql`${pendingReceipts.ocrData}->'verifiedAutomaticTotal'`;
    const confidence = sql`CASE WHEN jsonb_typeof(${proof}->'confidence') = 'number'
      THEN (${proof}->>'confidence')::numeric END`;
    const candidates = await db
      .select({ receipt: pendingReceipts })
      .from(pendingReceipts)
      .innerJoin(userPreferences, eq(userPreferences.userId, pendingReceipts.uploadedBy))
      .innerJoin(users, eq(users.id, pendingReceipts.uploadedBy))
      .innerJoin(householdMembers, and(eq(householdMembers.userId, pendingReceipts.uploadedBy),
        eq(householdMembers.householdId, pendingReceipts.householdId)))
      .where(
        and(
          eq(pendingReceipts.matchStatus, "pending"),
          isNull(pendingReceipts.matchedTransactionId),
          lte(pendingReceipts.nextMatchAt, new Date()),
          eq(pendingReceipts.ocrStatus, "completed"),
          eq(userPreferences.autoCreateFromReceipt, true),
          eq(userPreferences.requireOcrReview, false),
          isNull(users.erasedAt),
          inArray(householdMembers.role, ["owner", "admin", "member"]),
          sql`${userPreferences.ocrConfidenceThreshold} BETWEEN 0 AND 100`,
          sql`${confidence} BETWEEN ${userPreferences.ocrConfidenceThreshold} AND 100`,
          sql`${proof}->>'scanId' IS NOT NULL`,
          sql`${pendingReceipts.ocrConfidence} BETWEEN ${userPreferences.ocrConfidenceThreshold} AND 100`,
        )
      )
      .orderBy(asc(pendingReceipts.nextMatchAt), asc(pendingReceipts.id))
      .limit(limit);
    return candidates.map(({ receipt }) => receipt);
  }

  async findTransactionsForMatch(
    householdId: string,
    userId: string,
    criteria: {
      amountMin?: number;
      amountMax?: number;
      dateMin?: Date;
      dateMax?: Date;
      merchantPattern?: string;
      automaticTerms?: AutomaticReceiptTerms;
    },
    executor: Pick<typeof db, "select"> = db,
  ) {
    const conditions = [
      eq(transactions.householdId, householdId),
      eq(accounts.householdId, householdId),
      isNull(transactions.deletedAt),
      or(
        eq(transactions.isPrivate, false),
        eq(transactions.ownerUserId, userId)
      ),
      or(
        eq(accounts.isPrivate, false),
        eq(accounts.ownerUserId, userId)
      ),
    ];
    if (criteria.automaticTerms) {
      const { amount, currency, date } = criteria.automaticTerms;
      conditions.push(eq(transactions.type, "expense"), eq(transactions.amount, amount), eq(transactions.date, date),
        or(eq(transactions.currency, currency), isNull(transactions.currency)), eq(accounts.currency, currency), isNull(accounts.deletedAt));
    }

    if (criteria.amountMin !== undefined) {
      conditions.push(gte(transactions.amount, criteria.amountMin.toString()));
    }
    if (criteria.amountMax !== undefined) {
      conditions.push(lte(transactions.amount, criteria.amountMax.toString()));
    }
    if (criteria.dateMin) {
      conditions.push(
        gte(transactions.date, criteria.dateMin.toISOString().split("T")[0])
      );
    }
    if (criteria.dateMax) {
      conditions.push(
        lte(transactions.date, criteria.dateMax.toISOString().split("T")[0])
      );
    }
    if (criteria.merchantPattern && !criteria.automaticTerms) {
      conditions.push(
        ilike(transactions.name, `%${criteria.merchantPattern}%`)
      );
    }

    const results = await executor
      .select()
      .from(transactions)
      .innerJoin(accounts, eq(transactions.accountId, accounts.id))
      .where(and(...conditions))
      .orderBy(desc(transactions.date), desc(transactions.createdAt), desc(transactions.id))
      .limit(criteria.automaticTerms ? 2 : 20);

    return results.map((row) => row.transactions);
  }
}

export const receiptRepository = new ReceiptRepository();
