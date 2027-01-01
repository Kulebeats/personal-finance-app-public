/**
 * A-43: the Account Detail exporter writes RFC 4180 through server/core/csv.ts (doubled quotes,
 * multi-line cells in quotes). These cases build the export with the production writer and read it
 * back with the production client parser, so the two sides cannot drift into different grammars.
 */
import { describe, expect, it } from "vitest";
import { CsvDecimal, sanitizeCsvRow } from "../../../../../server/core/csv";
import { parseCsvRecords, parseTransactionCsv } from "../parseTransactionCsv";

const EXPORT_HEADER = "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags";
const LEGACY_HEADER = "Date,Merchant,Category,Account,Original Statement,Notes,Amount";

function exportLine(cells: { date: string; name: string; category?: string; original?: string;
  notes?: string; amount: string; tags?: string }): string {
  return sanitizeCsvRow([cells.date, cells.name, cells.category ?? "", "Synthetic Cheque",
    cells.original ?? "", cells.notes ?? "", new CsvDecimal(cells.amount), cells.tags ?? ""]);
}

describe("parseTransactionCsv reads what the account exporter writes", () => {
  it("round-trips a quoted merchant, a multi-line note and comma tags", () => {
    const csv = [EXPORT_HEADER,
      exportLine({ date: "2026-03-04", name: 'Shop "Corner" Ltd', category: "Groceries",
        original: "POS 1234, LUSAKA", notes: "first line\nsecond line", amount: "-58.12",
        tags: "food, weekly" }),
      exportLine({ date: "2026-03-05", name: "Salary", amount: "1200.00" }),
    ].join("\n");

    const rows = parseTransactionCsv(csv, "auto");

    expect(rows).toEqual([
      { date: "2026-03-04", merchant: 'Shop "Corner" Ltd', category: "Groceries",
        originalStatement: "POS 1234, LUSAKA", notes: "first line\nsecond line", amount: "-58.12",
        tags: "food, weekly" },
      { date: "2026-03-05", merchant: "Salary", category: undefined, originalStatement: undefined,
        notes: undefined, amount: "1200.00", tags: undefined },
    ]);
  });

  it("accepts CRLF line endings, a byte-order mark and a trailing line break", () => {
    const csv = `﻿${EXPORT_HEADER}\r\n${exportLine({ date: "2026-03-04", name: "Cafe",
      notes: "a\r\nb", amount: "-4.50" })}\r\n`;

    expect(parseTransactionCsv(csv, "auto")).toEqual([
      expect.objectContaining({ merchant: "Cafe", notes: "a\r\nb", amount: "-4.50" }),
    ]);
  });

  it("removes the export's formula apostrophe and keeps edge spaces in text (R2-03)", () => {
    const text = { name: "-Refund", category: "@Groceries", original: " =SUM(A1)", notes: "  indented note\n", tags: "+later, food" };
    const csv = [EXPORT_HEADER, exportLine({ date: " 2026-03-04 ", amount: "-4.50", ...text })].join("\n");
    expect(csv).toContain("'-Refund");

    const [row] = parseTransactionCsv(csv, "auto");

    expect(row).toEqual({ date: "2026-03-04", merchant: text.name, category: text.category,
      originalStatement: text.original, notes: text.notes, amount: "-4.50", tags: text.tags });
    // Text that merely starts with an apostrophe, which the exporter never added, is kept.
    const [plain] = parseTransactionCsv(`${EXPORT_HEADER}\n2026-03-05,'quoted' shop,,,,,-1.00,`, "auto");
    expect(plain.merchant).toBe("'quoted' shop");
  });

  it("accepts spaced, case-insensitive BOM headers and preserves grouped amounts and numeric tags", () => {
    const csv = ["\uFEFF Date , MERCHANT , Category , Account , Original   Statement , NOTES , amount , Tags ",
      '2026-03-04,Grouped,,,,,"-9,876,543,210,123.40",food',
      "2026-03-05,Numeric tag,,,,,1,234.56",
      "2026-03-06,Omitted tag,,,,,2.00",
    ].join("\n");

    expect(parseTransactionCsv(csv, "auto")).toEqual([
      expect.objectContaining({ merchant: "Grouped", amount: "-9876543210123.40", tags: "food" }),
      expect.objectContaining({ merchant: "Numeric tag", amount: "1", tags: "234.56" }),
      expect.objectContaining({ merchant: "Omitted tag", amount: "2.00", tags: undefined }),
    ]);
  });

  it("accepts the historical seven-column layout and a quoted grouped amount", () => {
    const csv = `${LEGACY_HEADER}\n2026-03-04,Shop,,,,,"1,234.56"`;
    expect(parseTransactionCsv(csv, "auto")).toEqual([
      expect.objectContaining({ merchant: "Shop", amount: "1234.56", tags: undefined }),
    ]);
  });

  it.each([
    ["a missing header", ""],
    ["a headerless data row", "2026-03-03,First shop,,,,,20.00,"],
    ["reordered columns", "Date,Merchant,Account,Category,Original Statement,Notes,Amount,Tags"],
    ["an unexpected amount label", "Date,Merchant,Category,Account,Original Statement,Notes,Total,Tags"],
    ["a missing required column", "Date,Merchant,Category,Account,Original Statement,Amount,Tags"],
    ["an additional header column", `${EXPORT_HEADER},Extra`],
  ])("rejects %s before interpreting its data", (_name, header) => {
    const csv = `${header}\n2026-03-04,Shop,,,,,25.00,food`;
    expect(() => parseTransactionCsv(csv, "auto")).toThrow(/header row/i);
  });

  it.each([
    ["unquoted grouping with a tag", EXPORT_HEADER, "2026-03-05,Shop,,,,,1,234.56,food"],
    ["unquoted grouping under a legacy header", LEGACY_HEADER, "2026-03-05,Shop,,,,,1,234.56"],
    ["an extra empty cell", EXPORT_HEADER, "2026-03-05,Shop,,,,,25.00,food,"],
    ["a missing required cell", EXPORT_HEADER, "2026-03-05,Shop,,,,25.00"],
  ])("rejects %s in the second data row", (_name, header, invalidRow) => {
    const csv = [header, "2026-03-04,First shop,,,,,25.00", invalidRow].join("\n");
    expect(() => parseTransactionCsv(csv, "auto")).toThrow(/Row 3:.*columns/i);
  });

  it.each(["12,34.56", "1,,234.56", "-1,23,456.78", "1,234.5,6"])(
    "rejects malformed grouping in a quoted second amount %s",
    amount => {
      const csv = [EXPORT_HEADER, "2026-03-04,First shop,,,,,25.00,food", `2026-03-05,Shop,,,,,"${amount}",food`].join("\n");
      expect(() => parseTransactionCsv(csv, "auto")).toThrow(/Row 3: Invalid amount/);
    },
  );

  it("rejects text after a closing quote on the second data row", () => {
    const csv = [EXPORT_HEADER,
      exportLine({ date: "2026-03-03", name: "First shop", amount: "25.00" }),
      '2026-03-04,Shop,Food,Cash,POS,"" "100.00",20',
    ].join("\n");
    expect(() => parseTransactionCsv(csv, "auto")).toThrow("Row 3: unexpected text after a closing quote");
  });

  it("refuses a quoted cell that is never closed instead of guessing", () => {
    expect(() => parseCsvRecords(`${EXPORT_HEADER}\n2026-03-04,"Cafe,,,,-4.50,`)).toThrow(/never closed/);
  });
});
