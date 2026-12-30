/** The most transactions the server accepts in one bulk request. */
export const BULK_REQUEST_LIMIT = 100;

export interface BulkResult {
  successCount: number;
  totalCount: number;
}

/**
 * Sends a bulk action in batches the server accepts, one after another, and
 * adds their counts. A failed batch stops the rest and rejects: earlier batches
 * may already have changed rows, so callers read them again on failure too.
 */
export async function sendInBatches(
  ids: readonly string[],
  send: (batch: string[]) => Promise<BulkResult>,
): Promise<BulkResult> {
  let total: BulkResult = { successCount: 0, totalCount: 0 };
  for (let start = 0; start < ids.length; start += BULK_REQUEST_LIMIT) {
    const { successCount, totalCount } = await send(ids.slice(start, start + BULK_REQUEST_LIMIT));
    total = { successCount: total.successCount + successCount, totalCount: total.totalCount + totalCount };
  }
  return total;
}
