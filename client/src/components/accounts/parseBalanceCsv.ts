import { restoreCsvFormulaText } from "@shared/csv-formula";
import { normalizeImportDate } from "@shared/import-date";
import { parseMoneyInputDecimal } from "@/lib/money";
import { parseCsvRecords } from "./parseTransactionCsv";

export interface BalanceHistoryRow {
  date: string;
  amount: string;
}

/** The snapshots hold cents; a finer amount is refused, never rounded. */
const MAX_DECIMALS = 2;
/** The largest balance, either way, a snapshot column (numeric(15,2)) can hold. */
const MAX_BALANCE = "9999999999999.99";

/** The export writes "Date,Amount"; "Balance" is accepted for the second column. */
function isBalanceHeader(cells: string[]): boolean {
  const [date, amount, ...extra] = cells.map((cell) => cell.toLowerCase());
  return date === "date" && (amount === "amount" || amount === "balance") && extra.every((cell) => cell === "");
}

/** The balance-history export's layout (Date, Amount), oldest first. The server checks the dates against the household calendar. */
export function parseBalanceCsv(text: string): BalanceHistoryRow[] {
  const [header, ...records] = parseCsvRecords(text)
    .map((cells, index) => ({ cells: cells.map((cell) => restoreCsvFormulaText(cell).trim()), rowNumber: index + 1 }));
  if (header && !isBalanceHeader(header.cells)) {
    // A missing header would cost the first balance; another column would be read as one.
    throw new Error("The first row must hold the column names: Date, Amount");
  }
  const dataRows = records.filter(({ cells }) => cells.some((cell) => cell !== ""));
  if (dataRows.length === 0) {
    throw new Error("CSV file must contain a header row and at least one data row");
  }

  const seenDates = new Set<string>();
  const rows = dataRows.map(({ cells, rowNumber }) => {
    const [date, amount, ...extra] = cells;
    if (amount === undefined) {
      throw new Error(`Row ${rowNumber}: Expected 2 columns (Date, Amount)`);
    }
    if (extra.some((cell) => cell !== "")) {
      // 1,234.56 without quotes is two cells; reading only the first would import 1.00.
      throw new Error(`Row ${rowNumber}: Expected 2 columns (Date, Amount). Put quotes around an amount that contains commas`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`Row ${rowNumber}: Invalid date format "${date}". Use YYYY-MM-DD`);
    }
    const day = normalizeImportDate(date);
    if (day.dateString === undefined) throw new Error(`Row ${rowNumber}, date "${date}": ${day.error}`);
    if (seenDates.has(date)) {
      throw new Error(`Row ${rowNumber}: Duplicate date "${date}". Each date must be unique`);
    }
    seenDates.add(date);
    const balance = parseMoneyInputDecimal(amount);
    if (balance === null) {
      throw new Error(`Row ${rowNumber}: Invalid amount format "${amount}"`);
    }
    if (balance.decimalPlaces() > MAX_DECIMALS) {
      throw new Error(`Row ${rowNumber}: Amount "${amount}" has more than ${MAX_DECIMALS} decimal places`);
    }
    if (balance.abs().gt(MAX_BALANCE)) {
      throw new Error(`Row ${rowNumber}: Amount "${amount}" is too large`);
    }
    return { date, amount: balance.toFixed(MAX_DECIMALS) };
  });
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/** Browsers name a CSV's type after the program that opens it (Excel, on Windows), so the file name decides too. */
export const isCsvFile = (file: File | undefined): file is File =>
  !!file && (file.type === "text/csv" || file.name.toLowerCase().endsWith(".csv"));
