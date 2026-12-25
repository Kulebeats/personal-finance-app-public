/**
 * Transaction Utilities
 *
 * Utility functions for transaction operations including CSV export.
 *
 * @module features/transactions/utils/export
 */

import { needsCsvFormulaPrefix } from "@shared/csv-formula";
import type { Transaction } from "@/lib/api";
import { format, parseISO } from "date-fns";
// Relative, not "@/": server suites import this file and alias only @shared.
import { householdCalendarToday } from "../../../lib/calendarZone";

/**
 * A quoted CSV text cell. Text a spreadsheet would run as a formula gets the
 * same leading apostrophe as the server's exports (server/core/csv.ts).
 */
function escapeCSV(value: string | undefined | null): string {
  const text = value ?? "";
  const str = needsCsvFormulaPrefix(text) ? `'${text}` : text;
  return `"${str.replaceAll('"', '""')}"`;
}

/**
 * The transactions as CSV text, each amount beside the currency it is in
 */
export function transactionsToCsv(transactions: Transaction[]): string {
  // CSV headers
  const headers = [
    "Date",
    "Name",
    "Amount",
    "Currency",
    "Type",
    "Category",
    "Account",
    "Notes",
    "Reviewed",
  ];

  // Convert transactions to CSV rows
  const rows = transactions.map((tx) => [
    format(parseISO(tx.date), "yyyy-MM-dd"),
    escapeCSV(tx.name),
    typeof tx.amount === "object" ? tx.amount.amount : String(tx.amount),
    (typeof tx.amount === "object" ? tx.amount.currency : tx.currency) ?? "",
    tx.type,
    escapeCSV(tx.categoryName),
    escapeCSV(tx.accountName),
    escapeCSV(tx.notes),
    tx.reviewedAt ? "Yes" : "No",
  ]);

  // Build CSV content
  return [
    headers.join(","),
    ...rows.map((row) => row.join(",")),
  ].join("\n");
}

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
