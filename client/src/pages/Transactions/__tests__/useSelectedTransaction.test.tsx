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

/** Two category edits in a row, both still unanswered. */
function editCategoryTwice() {
  const first = Promise.withResolvers<TransactionWithDetails>();
  const second = Promise.withResolvers<TransactionWithDetails>();
  save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const view = openWindow();
  act(() => view.current.handleUpdateTransaction("tx-1", { categoryId: "cat-2" }));
  act(() => view.current.handleUpdateTransaction("tx-1", { categoryId: "cat-3" }));
  const shown = () => view.current.selectedTransaction?.categoryId;
  const accept = (edit: typeof first) => act(async () => edit.resolve(open));
  const refuse = (edit: typeof first) => act(async () => edit.reject(new Error("synthetic refusal")));
  const reopen = (transaction: TransactionWithDetails) => act(() => {
    view.current.setSelectedTransaction(null);
    view.current.setSelectedTransaction(transaction);
  });
  const edit = (categoryId: string) => act(async () => view.current.handleUpdateTransaction("tx-1", { categoryId }));
  return { first, second, shown, accept, refuse, reopen, edit };
}

it("keeps the newer category when an older edit is refused, before or after the newer one is saved", async () => {
  const late = editCategoryTwice();
  await late.accept(late.second);
  await late.refuse(late.first);
  expect(late.shown()).toBe("cat-3");

  const early = editCategoryTwice();
  await early.refuse(early.first);
  expect(early.shown()).toBe("cat-3");
  await early.accept(early.second);
  expect(early.shown()).toBe("cat-3");
});

it("goes back to the last saved category when the newest edit is refused", async () => {
  const saved = editCategoryTwice();
  await saved.accept(saved.first);
  await saved.refuse(saved.second);
  expect(saved.shown()).toBe("cat-2");

  const savedLater = editCategoryTwice();
  await savedLater.refuse(savedLater.second);
  expect(savedLater.shown()).toBe("cat-1");
  await savedLater.accept(savedLater.first);
  expect(savedLater.shown()).toBe("cat-2");

  const neither = editCategoryTwice();
  await neither.refuse(neither.first);
  await neither.refuse(neither.second);
  expect(neither.shown()).toBe("cat-1");
});

it("leaves a window opened again on its stored values when an earlier edit is refused", async () => {
  const { first, second, shown, refuse, reopen } = editCategoryTwice();
  reopen({ ...open, categoryId: "cat-9" });
  await refuse(first);
  await refuse(second);
  expect(shown()).toBe("cat-9");
});

it("shows an earlier edit that is saved after the window was opened again, but not over a newer edit", async () => {
  const saved = editCategoryTwice();
  saved.reopen(open);
  await saved.accept(saved.second);
  await saved.accept(saved.first);
  expect(saved.shown()).toBe("cat-3");

  const edited = editCategoryTwice();
  edited.reopen(open);
  save.mockResolvedValueOnce(open);
  await edited.edit("cat-4");
  await edited.accept(edited.first);
  await edited.accept(edited.second);
  expect(edited.shown()).toBe("cat-4");
});
