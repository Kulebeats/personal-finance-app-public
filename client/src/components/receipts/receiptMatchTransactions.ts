import { isValid, parseISO } from "date-fns";
import type { MoneyDto } from "@/lib/api";

export type TransactionMatchItem = {
  id: string;
  name: string;
  originalName?: string | null;
  type: string;
  amount: MoneyDto;
  date: string;
};

type ReadableTransaction = Omit<TransactionMatchItem, "amount"> & {
  amount: { amount: string; currency: string | null };
};

const transactionTypes = new Set(["income", "expense", "transfer", "balance_adjustment", "asset_settlement"]);
const calendarDay = /^\d{4}-\d{2}-\d{2}$/;
const decimalAmount = /^-?\d+(\.\d+)?$/;

function isReadableTransaction(input: unknown): input is ReadableTransaction {
  if (input === null || typeof input !== "object") return false;
  const { id, name, originalName, type, date, amount } = input as Record<string, unknown>;
  if (
    typeof id !== "string" || !id.trim() ||
    typeof name !== "string" || !name.trim() ||
    (originalName != null && typeof originalName !== "string") ||
    typeof type !== "string" || !transactionTypes.has(type) ||
    typeof date !== "string" || !calendarDay.test(date) || !isValid(parseISO(date)) ||
    amount === null || typeof amount !== "object"
  ) return false;

  const { amount: value, currency } = amount as Record<string, unknown>;
  return typeof value === "string" && decimalAmount.test(value) && Number.isFinite(Number(value)) &&
    (currency === null || (typeof currency === "string" && !!currency && currency.trim() === currency));
}

export function readReceiptMatchTransactions(input: unknown) {
  if (!Array.isArray(input) || !input.every(isReadableTransaction)) return undefined;
  // The transaction API explicitly uses null when the amount's currency is unknown.
  const transactions = input.filter((row): row is TransactionMatchItem => row.amount.currency !== null);
  return { transactions, hasUnknownCurrency: transactions.length < input.length };
}
