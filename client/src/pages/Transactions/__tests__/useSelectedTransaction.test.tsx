/** NEW-37: a quick edit in the details window shows at once and is undone if the server refuses it. */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { TransactionWithDetails } from "@/features/transactions";
import { useSelectedTransaction } from "../useSelectedTransaction";

const save = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useTransactions", () => ({ useUpdateTransaction: () => ({ mutateAsync: save }) }));

const open: TransactionWithDetails = {
  id: "tx-1", householdId: "hh", accountId: "account", name: "Synthetic market", date: "2026-02-12",
  amount: { amount: "12.35", currency: "ZMW" }, type: "expense", notes: "Stored note", categoryId: "cat-1",
  isPending: false, isRecurring: false, isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false,
  createdAt: "2026-02-12T12:00:00Z", updatedAt: "2026-02-12T12:00:00Z",
};

beforeEach(() => save.mockReset());

function openWindow() {
  const { result } = renderHook(() => useSelectedTransaction());
  act(() => result.current.setSelectedTransaction(open));
  return result;
}

it("keeps an accepted edit", async () => {
  save.mockResolvedValue(open);
  const view = openWindow();
  await act(async () => view.current.handleUpdateTransaction("tx-1", { notes: "New note" }));

  expect(save).toHaveBeenCalledExactlyOnceWith({ id: "tx-1", data: { notes: "New note" } });
  expect(view.current.selectedTransaction?.notes).toBe("New note");
});

it("puts back only the refused field", async () => {
  const refusal = Promise.withResolvers<never>();
  save.mockResolvedValueOnce(open).mockReturnValueOnce(refusal.promise);
  const view = openWindow();
  await act(async () => view.current.handleUpdateTransaction("tx-1", { categoryId: "cat-2" }));
  act(() => view.current.handleUpdateTransaction("tx-1", { notes: "New note" }));
  expect(view.current.selectedTransaction?.notes).toBe("New note");

  refusal.reject(new Error("synthetic refusal"));
  await waitFor(() => expect(view.current.selectedTransaction?.notes).toBe("Stored note"));
  expect(view.current.selectedTransaction?.categoryId).toBe("cat-2");
});

it("does not reopen a window that was closed before the refusal", async () => {
  const refusal = Promise.withResolvers<never>();
  save.mockReturnValueOnce(refusal.promise);
  const view = openWindow();
  act(() => {
    view.current.handleUpdateTransaction("tx-1", { notes: "New note" });
    view.current.setSelectedTransaction(null);
  });
  await act(async () => {
    refusal.reject(new Error("synthetic refusal"));
    await refusal.promise.catch(() => undefined);
  });
  expect(view.current.selectedTransaction).toBeNull();
});
