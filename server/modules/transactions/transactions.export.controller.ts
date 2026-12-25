import type { Request, Response } from "express";
import { createCsv, CsvDecimal } from "../../core/csv";
import { ValidationError } from "../../core/errors";
import { householdRepository } from "../../repositories/HouseholdRepository";
import { readTransactionListExport } from "../../repositories/TransactionListExport";
import type { TransactionWithNames } from "../../repositories/TransactionRepository";
import { transactionService } from "./transactions.service";
import { listTransactionsQuerySchema } from "./transactions.validation";

const HEADERS = ["Date", "Name", "Amount", "Currency", "Type", "Category", "Account", "Notes", "Reviewed"];

function transactionListCsv(rows: TransactionWithNames[]): string {
  return createCsv(HEADERS, rows.map(row => [
    row.date, row.name, new CsvDecimal(row.amount), row.currency, row.type,
    row.categoryName, row.accountName, row.notes, row.reviewedAt ? "Yes" : "No",
  ]));
}

/**
 * Download every transaction the list's filters match
 * GET /api/transactions/export
 */
export async function exportList(req: Request, res: Response): Promise<void> {
  const { householdId, userId } = req.householdContext!;
  const query = listTransactionsQuerySchema.safeParse(req.query);
  if (!query.success) throw new ValidationError("Invalid query parameters", query.error.errors);

  const { limit: _limit, offset: _offset, tagIds, amountMin, amountMax, ...filters } = query.data;
  if (tagIds?.length) await transactionService.validateTagIds(tagIds, householdId);
  // R-07: the file holds pending rows exactly when the list does.
  const preferences = await householdRepository.findPreferences(householdId);

  const csv = await readTransactionListExport(householdId, userId, {
    ...filters, tagIds, amountMin: amountMin?.toString(), amountMax: amountMax?.toString(),
    includePending: preferences?.showPendingTransactions ?? true,
  }, transactionListCsv);

  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", 'attachment; filename="transactions.csv"');
  res.send(csv);
}
