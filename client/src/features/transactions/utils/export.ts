/**
 * Transaction Utilities
 *
 * Builds the data for a copy of a transaction.
 *
 * @module features/transactions/utils/export
 */

import type { Transaction } from "@/lib/api";
// Relative, not "@/": server suites import this file and alias only @shared.
import { householdCalendarToday } from "../../../lib/calendarZone";

/**
 * Duplicate a transaction (returns data for creating a new transaction)
 */
export function duplicateTransaction(
  transaction: Transaction,
  date = householdCalendarToday(),
) {
  return {
    accountId: transaction.accountId,
    ownerUserId: transaction.ownerUserId,
    date,
    name: `${transaction.name || "Transaction"} (copy)`,
    amount: transaction.amount,
    type: transaction.type,
    categoryId: transaction.categoryId ?? undefined,
    merchantId: transaction.merchantId ?? undefined,
    isPending: false,
    isRecurring: false,
    isExcludedFromReports: transaction.isExcludedFromReports,
    isExcludedFromBudget: transaction.isExcludedFromBudget,
    isPrivate: transaction.isPrivate,
    notes: transaction.notes ?? undefined,
  };
}
