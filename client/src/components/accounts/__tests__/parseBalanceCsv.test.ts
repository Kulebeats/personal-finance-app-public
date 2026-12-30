import { describe, expect, it } from "vitest";
import { parseBalanceCsv } from "../parseBalanceCsv";

const rows = (...lines: string[]) => parseBalanceCsv(["Date,Amount", ...lines].join("\r\n"));

describe("parseBalanceCsv", () => {
  it("reads whole amounts exactly as written, oldest first", () => {
    expect(rows(
      '2026-03-02,"1,234.56"',
      '"2026-03-01"," -40.5 "',
      "",
      "2026-02-28,0009007199254740.93",
      "2026-02-27,'-12.00",
      "2026-02-26,-9999999999999.99",
    )).toEqual([
      { date: "2026-02-26", amount: "-9999999999999.99" },
      { date: "2026-02-27", amount: "-12.00" },
      { date: "2026-02-28", amount: "9007199254740.93" },
      { date: "2026-03-01", amount: "-40.50" },
      { date: "2026-03-02", amount: "1234.56" },
    ]);
  });

  it.each([
    ["an amount split by its own comma", "2026-03-02,1,234.56", /Row 2: .*quotes/],
    ["an amount finer than a cent", "2026-03-02,2.675", /Row 2: .*2 decimal places/],
    ["an amount too large to store", "2026-03-02,10000000000000.00", /Row 2: Amount "10000000000000.00" is too large/],
    ["a negative amount too large to store", "2026-03-02,-10000000000000.00", /Row 2: .*too large/],
    ["an amount that is not a number", "2026-03-02,12abc", /Row 2: Invalid amount format "12abc"/],
    ["a missing amount", "2026-03-02", /Row 2: Expected 2 columns/],
    ["another date layout", "02/03/2026,5.00", /Row 2: Invalid date format "02\/03\/2026"/],
    ["a day that does not exist", "2026-02-30,5.00", /Row 2, date "2026-02-30": .*does not exist/],
    ["a repeated date", "2026-03-02,5.00\n2026-03-02,6.00", /Row 3: Duplicate date/],
    ["text joined on after a closing quote", "2026-03-02,\"1\"2", /Row 2: .*closing quote/],
    ["a second quoted value in one cell", "2026-03-01,1.00\n2026-03-02,\"\" \"100.00\"", /Row 3: .*closing quote/],
    ["a file with only a header", "", /at least one data row/],
  ])("refuses %s", (_case, line, message) => {
    expect(() => rows(line)).toThrow(message);
  });

  it("refuses a file without its header row rather than dropping the first balance", () => {
    expect(() => parseBalanceCsv("2025-01-01,125\n2025-02-01,250")).toThrow(/first row .*Date, Amount/);
    expect(() => parseBalanceCsv("Date,Quantity\n2025-02-01,250")).toThrow(/first row .*Date, Amount/);
    expect(() => parseBalanceCsv("Date,Amount,Fee\n2025-02-01,250")).toThrow(/first row .*Date, Amount/);
    expect(parseBalanceCsv("\uFEFF\"date\" , Balance\n2025-02-01,250")).toEqual([{ date: "2025-02-01", amount: "250.00" }]);
  });
});
