/**
 * NEW-35/NEW-37: Export writes every transaction the filters match, not only
 * the rows the list has loaded, and each amount names its currency.
 */
import { renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Transaction } from "@/lib/api";
import { transactionsToCsv } from "../../utils/export";
import { readAllTransactions, useTransactionExport } from "../useTransactionExport";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), download: vi.fn(),
  toast: { info: vi.fn(), loading: vi.fn(() => "progress"), success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ transactionsApi: { list: mocks.list } }));
vi.mock("@/lib/protected-media", () => ({ downloadProtectedBlob: mocks.download }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

function transaction(id: string, overrides: Partial<Transaction> = {}): Transaction {
  return {
    id, householdId: "household", accountId: "account", date: "2026-12-01", name: `Row ${id}`,
    amount: { amount: "12.50", currency: "ZMW" }, type: "expense", isPending: false, isRecurring: false,
    isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false, accountName: "Main",
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...overrides,
  };
}
const household = Array.from({ length: 230 }, (_, index) => transaction(String(index)));
/** The server's reply: one page of `rows`, counted against `totalCount`. */
const page = (rows: Transaction[], totalCount: number) => ({ transactions: rows, pagination: { totalCount } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockImplementation(async ({ limit, offset }: { limit: number; offset: number }) =>
    page(household.slice(offset, offset + limit), household.length));
});

it("exports all 230 matching transactions with the page's filters", async () => {
  const { result } = renderHook(() => useTransactionExport({ search: "row", accountId: "account" }, true));
  await result.current();

  expect(mocks.list.mock.calls.map(([params]) => params)).toEqual([0, 100, 200].map(offset =>
    ({ search: "row", accountId: "account", limit: 100, offset })));
  expect(mocks.download).toHaveBeenCalledTimes(1);
  expect(mocks.toast.success).toHaveBeenCalledWith("Exported 230 transactions", { id: "progress" });
  expect((await readAllTransactions({})).map(row => row.id)).toEqual(household.map(row => row.id));
});

it.each([
  ["the count changes", page(household.slice(100, 200), 231)],
  ["a row comes back twice", page(household.slice(99, 199), 230)],
  ["the rows run out early", page([], 230)],
])("writes no file when %s between pages", async (_case, second) => {
  mocks.list.mockResolvedValueOnce(page(household.slice(0, 100), 230)).mockResolvedValueOnce(second);
  const { result } = renderHook(() => useTransactionExport({}, true));
  await result.current();

  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.toast.error).toHaveBeenCalledWith(
    "Your transactions changed while the file was being prepared. Please export again.", { id: "progress" });
});

it("says so when no transaction matches, and writes no file", async () => {
  mocks.list.mockResolvedValue(page([], 0));
  const { result } = renderHook(() => useTransactionExport({}, true));
  await result.current();

  expect(mocks.toast.info).toHaveBeenCalledWith("No transactions to export", { id: "progress" });
  expect(mocks.download).not.toHaveBeenCalled();
});

it("names each amount's currency and keeps a formula as text", () => {
  const csv = transactionsToCsv([
    transaction("a", { name: "=1+1", categoryName: 'Food "out"' }),
    transaction("b", { amount: { amount: "7.00", currency: "USD" }, notes: "-5" }),
  ]);
  expect(csv.split("\n")).toEqual([
    "Date,Name,Amount,Currency,Type,Category,Account,Notes,Reviewed",
    `2026-12-01,"'=1+1",12.50,ZMW,expense,"Food ""out""","Main","",No`,
    `2026-12-01,"Row b",7.00,USD,expense,"","Main","'-5",No`,
  ]);
});
