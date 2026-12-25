/**
 * What a merchant merge or its undo did, in words (ORG-008). The server counts
 * only the transactions the caller can see
 * (server/modules/merchants/merchants.lifecycle.service.ts).
 */
export interface MerchantMergeResult {
  merged: true;
  targetMerchantId: string;
  mergeHistoryId: string;
  mergedTransactionCount: number;
}

export interface MerchantUndoMergeResult {
  restoredTransactionCount: number;
  skippedTransactionCount: number;
}

function transactions(count: number): string {
  return `${count} transaction${count === 1 ? "" : "s"}`;
}

export function mergeMessage(result: MerchantMergeResult): string {
  return `Moved ${transactions(result.mergedTransactionCount)}.`;
}

/** A row edited to another merchant since the merge stays where it was put. */
export function undoMergeMessage(result: MerchantUndoMergeResult): string {
  const restored = `Moved back ${transactions(result.restoredTransactionCount)}.`;
  if (result.skippedTransactionCount === 0) return restored;
  return `${restored} Left ${transactions(result.skippedTransactionCount)} changed since the merge.`;
}
