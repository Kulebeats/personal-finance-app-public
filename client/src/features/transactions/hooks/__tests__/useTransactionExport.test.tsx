/** NEW-32/NEW-37: Export asks the server for every row the filters match. */
import { renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useTransactionExport } from "../useTransactionExport";

const mocks = vi.hoisted(() => ({
  exportCsv: vi.fn(), download: vi.fn(),
  toast: { info: vi.fn(), loading: vi.fn(() => "progress"), success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ transactionsApi: { exportCsv: mocks.exportCsv } }));
vi.mock("@/lib/protected-media", () => ({ downloadProtectedBlob: mocks.download }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const file = new Blob(["Date"], { type: "text/csv" });
const filters = { search: "rent", accountId: "account" };
beforeEach(() => { vi.clearAllMocks(); mocks.exportCsv.mockResolvedValue(file); });

it("downloads the server's file for the page's filters", async () => {
  const { result } = renderHook(() => useTransactionExport(filters, { isReady: true, isEmpty: false }));
  await result.current();

  expect(mocks.exportCsv).toHaveBeenCalledWith(filters, null);
  expect(mocks.download).toHaveBeenCalledWith(file, expect.stringMatching(/^transactions_\d{4}-\d{2}-\d{2}\.csv$/), null);
  expect(mocks.toast.success).toHaveBeenCalledWith("Your transactions have been downloaded.", { id: "progress" });
});

it("says the export failed and writes no file when the server refuses", async () => {
  mocks.exportCsv.mockRejectedValue(new Error("refused"));
  const { result } = renderHook(() => useTransactionExport(filters, { isReady: true, isEmpty: false }));
  await result.current();

  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.toast.error).toHaveBeenCalledWith("Unable to export your transactions. Please try again.", { id: "progress" });
});

it.each([
  [{ isReady: true, isEmpty: true }, "No transactions to export"],
  [{ isReady: false, isEmpty: true }, "Transactions are still loading. Please try again in a moment."],
])("asks for no file when the list is %j", async (state, message) => {
  const { result } = renderHook(() => useTransactionExport(filters, state));
  await result.current();

  expect(mocks.exportCsv).not.toHaveBeenCalled();
  expect(mocks.toast.info).toHaveBeenCalledWith(message);
});
