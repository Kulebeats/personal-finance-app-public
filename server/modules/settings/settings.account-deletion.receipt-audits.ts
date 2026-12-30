import { and, eq, exists, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { auditLogs, pendingReceipts, transactions } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";

/**
 * Private receipt LINK and receipt-match UPDATE audits lack a household FK for last-member erasure.
 * The caller removes these audits and conversion proof before deleting receipt and posting rows.
 */
export async function deleteHouseholdPrivateReceiptLinks(tx: TransactionType, householdId: string): Promise<void> {
  const receipts = tx.select({ id: pendingReceipts.id }).from(pendingReceipts)
    .where(eq(pendingReceipts.householdId, householdId));
  const receiptStillExists = tx.select({ id: pendingReceipts.id }).from(pendingReceipts)
    .where(eq(pendingReceipts.id, auditLogs.entityId));
  const postingIds = tx.select({ id: sql<string>`${transactions.id}::text` }).from(transactions)
    .where(eq(transactions.householdId, householdId));

  // A live receipt establishes scope. For a deleted receipt, recover scope from its posting.
  // Normalize the audit's UUID text for comparison without casting malformed details to uuid.
  await tx.delete(auditLogs).where(and(
    isNull(auditLogs.householdId),
    eq(auditLogs.entityType, "receipt"),
    eq(auditLogs.action, "LINK"),
    isNotNull(auditLogs.entityId),
    or(inArray(auditLogs.entityId, receipts), and(
      notExists(receiptStillExists),
      inArray(sql<string>`lower(${auditLogs.details}->>'transactionId')`, postingIds),
    )),
  ));

  const ownedPostingIds = tx.select({ id: transactions.id }).from(transactions)
    .where(eq(transactions.householdId, householdId));
  const postingStillExists = tx.select({ id: transactions.id }).from(transactions)
    .where(eq(transactions.id, auditLogs.entityId));
  const auditReceiptId = sql<string>`${auditLogs.details}->>'receiptId'`;
  // Validate the audit text before casting so the receipt ID stays indexable.
  const matchesReceipt = eq(pendingReceipts.id, sql<string | null>`
    CASE WHEN (${auditReceiptId}) COLLATE "C" ~ '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$'
      THEN (${auditReceiptId})::uuid
      ELSE NULL
    END
  `);
  const ownedReceipt = tx.select({ id: pendingReceipts.id }).from(pendingReceipts)
    .where(and(matchesReceipt, eq(pendingReceipts.householdId, householdId)));
  const foreignReceipt = tx.select({ id: pendingReceipts.id }).from(pendingReceipts)
    .where(and(matchesReceipt, ne(pendingReceipts.householdId, householdId)));

  // Prefer the posting's household. If the posting has been deleted, fall back
  // to the surviving receipt. A live receipt from another household blocks purging.
  await tx.delete(auditLogs).where(and(
    isNull(auditLogs.householdId),
    eq(auditLogs.entityType, "transaction"),
    eq(auditLogs.action, "UPDATE"),
    eq(sql<string>`${auditLogs.details}->>'operation'`, "receiptMatch"),
    isNotNull(auditLogs.entityId),
    notExists(foreignReceipt),
    or(
      inArray(auditLogs.entityId, ownedPostingIds),
      and(notExists(postingStillExists), exists(ownedReceipt)),
    ),
  ));
}
