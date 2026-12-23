/**
 * Report Repository Types
 *
 * Shared types used across report repositories.
 *
 * @module repositories/reports/types
 */

import type { TransactionType } from "../../utils/withTransaction";

/**
 * Extends query types with userId for visibility filtering
 */
export type QueryWithUser<T> = T & { userId?: string };

/** A denomination read by the caller inside the same reporting transaction. */
export type SpendingBreakdownSnapshot = {
  tx: TransactionType;
  currency: string;
  activeAccountsOnly?: boolean;
};

/**
 * Report context with household and user info
 */
export interface ReportContext {
  householdId: string;
  baseCurrency: string;
  userId?: string;
}

/**
 * Date range filter for reports
 */
export interface DateRangeFilter {
  from: string;
  to: string;
}
