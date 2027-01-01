// Relative, so the server real-DB round-trip test (R2-03) can load this production parser.
import { isParsableMoneyString, parseMoneyInputDecimal } from "../../lib/money";
import { normalizeImportDate, type ImportDateFormat } from "@shared/import-date";
import { restoreCsvFormulaText } from "@shared/csv-formula";
import type { TransactionImportRow } from "@/lib/api";

const BYTE_ORDER_MARK = "﻿";
const MIN_COLUMNS = 7;

/**
 * A-43: RFC 4180 records, the grammar server/core/csv.ts writes. A quoted cell may hold commas,
 * doubled quotes ("") and line breaks, so records are split by the quote-aware scan, never by lines.
 */
export function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let isQuoteClosed = false;
  const source = text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (inQuotes) {
      if (char !== '"') field += char;
      else if (source[i + 1] === '"') { field += '"'; i++; }
      else { inQuotes = false; isQuoteClosed = true; }
    } else if (char === '"' && field.trim() === "" && !isQuoteClosed) { field = ""; inQuotes = true; }
    else if (char === ",") { record = [...record, field]; field = ""; isQuoteClosed = false; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i++;
      records.push([...record, field]);
      record = []; field = ""; isQuoteClosed = false;
    } else if (isQuoteClosed && char.trim() !== "") {
      // "1"2 is not 12: joining the pieces would invent a value.
      throw new Error(`Row ${records.length + 1}: unexpected text after a closing quote`);
    } else field += char;
  }
  if (inQuotes) throw new Error(`Row ${records.length + 1}: a quoted cell is never closed`);
  if (record.length > 0 || field !== "") records.push([...record, field]);
  return records;
}

const isBlankRecord = (fields: string[]) => fields.every(field => field.trim() === "");
const TRANSACTION_HEADERS = ["Date", "Merchant", "Category", "Account", "Original Statement", "Notes", "Amount", "Tags"];

/** Account-export CSV layout; calendar parsing is shared with the global wizard. */
export function parseTransactionCsv(text: string, dateFormat: ImportDateFormat): TransactionImportRow[] {
  const [header, ...records] = parseCsvRecords(text);
  if (!header || (header.length !== MIN_COLUMNS && header.length !== TRANSACTION_HEADERS.length) ||
      header.some((field, index) => field.trim().replace(/[ \t]+/g, " ").toLowerCase() !== TRANSACTION_HEADERS[index].toLowerCase())) {
    throw new Error(`CSV header row must list ${TRANSACTION_HEADERS.slice(0, MIN_COLUMNS).join(", ")} in order, followed by optional Tags`);
  }

  const dataRows = records.map((fields, index) => ({ fields, rowNumber: index + 2 }))
    .filter(({ fields }) => !isBlankRecord(fields));
  if (dataRows.length === 0) {
    throw new Error("CSV file must contain a header row and at least one data row");
  }
  return dataRows.map(({ fields: rawFields, rowNumber }) => {
    if (rawFields.length < MIN_COLUMNS || rawFields.length > header.length) {
      const expectedWidth = header.length === MIN_COLUMNS ? String(MIN_COLUMNS) : `${MIN_COLUMNS} or ${header.length}`;
      throw new Error(`Row ${rowNumber}: Expected ${expectedWidth} columns, got ${rawFields.length}`);
    }
    // R2-03: text cells keep their edge spaces and lose only the exporter's formula apostrophe.
    const [rawDate, merchant, category, , originalStatement, notes, rawAmount, tags] = rawFields.map(restoreCsvFormulaText);
    const date = rawDate.trim();
    const amount = rawAmount.trim();
    if (!date || !merchant.trim() || !amount) throw new Error(`Row ${rowNumber}: Date, Merchant, and Amount are required`);
    const normalized = normalizeImportDate(date, dateFormat);
    if (normalized.dateString === undefined) throw new Error(`Row ${rowNumber}, date "${date}": ${normalized.error}`);
    const validAmount = amount.includes(",") ? parseMoneyInputDecimal(amount) !== null : isParsableMoneyString(amount);
    if (!validAmount) throw new Error(`Row ${rowNumber}: Invalid amount "${amount}"`);
    const normalizedAmount = amount.replace(/,/g, "");
    return { date: normalized.dateString, merchant, category: category || undefined,
      originalStatement: originalStatement || undefined, notes: notes || undefined,
      amount: normalizedAmount, tags: tags || undefined };
  });
}
