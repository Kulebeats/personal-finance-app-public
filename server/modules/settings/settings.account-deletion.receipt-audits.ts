import { and, eq, inArray, isNotNull, isNull, notExists, or, sql } from "drizzle-orm";
import { auditLogs, pendingReceipts, transactions } from "@shared/schema";
import type { TransactionType } from "../../utils/withTransaction";

/**
 * Private receipt LINK audits have no household FK to cascade on last-member erasure.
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
}
