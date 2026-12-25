import { useRef } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { transactionsApi, type ListTransactionsParams, type Transaction } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { assertOperationLifetime, captureOperationLifetime } from "@/lib/operation-lifetime";
import { downloadProtectedBlob } from "@/lib/protected-media";
import { transactionsToCsv } from "../utils/export";

type ExportFilters = Omit<ListTransactionsParams, "limit" | "offset">;

/** The most rows the server returns at once. */
const PAGE_SIZE = 100;

class TransactionListChanged extends Error {
  constructor() { super("Your transactions changed while the file was being prepared. Please export again."); }
}

/**
 * Every transaction the filters match, not only the rows the list has loaded.
 * Refuses if the list changes between pages, because a row could then be
 * missing from the file or in it twice.
 */
export async function readAllTransactions(filters: ExportFilters): Promise<Transaction[]> {
  const operation = captureOperationLifetime();
  const rows = new Map<string, Transaction>();
  let total: number | undefined;
  do {
    const page = await transactionsApi.list({ ...filters, limit: PAGE_SIZE, offset: rows.size });
    assertOperationLifetime(operation);
    total ??= page.pagination.totalCount;
    const expected = rows.size + page.transactions.length;
    page.transactions.forEach((transaction) => rows.set(transaction.id, transaction));
    const isEndedEarly = page.transactions.length === 0 && rows.size < total;
    if (page.pagination.totalCount !== total || rows.size !== expected || isEndedEarly) throw new TransactionListChanged();
  } while (rows.size < total);
  return Array.from(rows.values());
}

/** Downloads every transaction the filters match as a CSV file. */
export function useTransactionExport(filters: ExportFilters, isReady: boolean) {
  const isExporting = useRef(false);

  return async () => {
    if (isExporting.current) return;
    if (!isReady) { toast.info("Transactions are still loading. Please try again in a moment."); return; }
    isExporting.current = true;
    const progress = toast.loading("Preparing your export…");
    try {
      const operation = captureOperationLifetime();
      const transactions = await readAllTransactions(filters);
      if (transactions.length === 0) { toast.info("No transactions to export", { id: progress }); return; }
      const file = new Blob([transactionsToCsv(transactions)], { type: "text/csv;charset=utf-8;" });
      downloadProtectedBlob(file, `transactions_${format(new Date(), "yyyy-MM-dd")}.csv`, operation);
      toast.success(`Exported ${transactions.length} transaction${transactions.length === 1 ? "" : "s"}`, { id: progress });
    } catch (error) {
      toast.error(error instanceof TransactionListChanged ? error.message
        : userErrorMessage(error, "Unable to export your transactions. Please try again."), { id: progress });
    } finally {
      isExporting.current = false;
    }
  };
}
