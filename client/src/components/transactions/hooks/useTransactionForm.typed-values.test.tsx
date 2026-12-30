import { useEffect, useLayoutEffect } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Controller } from "react-hook-form";
import { beforeEach, expect, it, vi } from "vitest";
import type { Transaction } from "@/lib/api";
import { useTransactionForm } from "./useTransactionForm";

const loaded = vi.hoisted(() => ({ tags: undefined as { id: string }[] | undefined, prefs: undefined as object | undefined }));
const update = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "groceries" }));
vi.mock("@/hooks/useTransactions", () => ({
  useCreateTransaction: () => ({}), useUpdateTransaction: () => ({ mutateAsync: update }), useDeleteTransaction: () => ({}),
  useCreateTransfer: () => ({}), useUpdateTransfer: () => ({}),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: [{ id: "cash", currency: "ZMW" }] }) }));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({}) }));
vi.mock("@/hooks/useGoals", () => ({
  useGoals: () => ({}), useLinkTransaction: () => ({}), useTransactionGoalLinks: () => ({}),
  useUnlinkTransactionFromGoal: () => ({}),
}));
vi.mock("@/hooks/use-settings", () => ({
  useProfile: () => ({ data: { id: "actor" } }),
  useCreateMerchant: () => ({}), useUpdateMerchant: () => ({}), useUserPreferences: () => ({ data: loaded.prefs }),
}));
vi.mock("@/hooks/useRecurring", () => ({ useCreateRecurringTransaction: () => ({}) }));
vi.mock("@/hooks", () => ({
  useTransactionTags: () => ({ data: loaded.tags }), useSetTransactionTags: () => ({}), useAddTagsToTransaction: () => ({}),
}));
vi.mock("@/hooks/useTransactionReceipt", () => ({ useTransactionReceipt: () => ({ captureReceiptLink: () => undefined }) }));
vi.mock("@/hooks/useTransactionAttachments", () => ({
  useTransactionAttachments: () => ({ attachments: [], clearAttachments() {}, uploadAll() {} }),
}));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ currency: "ZMW" }) }));

const saved: Transaction = {
  id: "groceries", householdId: "household", accountId: "cash", date: "2026-01-10", name: "Groceries",
  amount: { amount: "25.00", currency: "ZMW" }, type: "expense",
  isPending: false, isRecurring: false, isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false,
  createdAt: "2026-01-10T10:00:00.000Z", updatedAt: "2026-01-10T10:00:00.000Z",
};

let current: ReturnType<typeof useTransactionForm>;
/** `typing` runs as the screen updates, before the form has reacted to what just loaded. */
function Editor({ transaction = saved, typing }: { transaction?: Transaction; typing?: () => void }) {
  current = useTransactionForm({ transaction, open: true });
  useLayoutEffect(() => typing?.(), [typing]);
  return null;
}
const typeAmount = () => current.form.setValue("amount", "40.00", { shouldDirty: true });

beforeEach(() => { loaded.tags = undefined; loaded.prefs = undefined; update.mockClear(); });

it("keeps an amount typed at the moment the tags arrive", () => {
  const { rerender } = render(<Editor />);
  expect(current.form.getValues("amount")).toBe("25");

  loaded.tags = [{ id: "food" }];
  rerender(<Editor typing={typeAmount} />);

  expect(current.form.getValues("amount")).toBe("40.00");
  expect(current.form.getValues("tags")).toEqual(["food"]);
});

it("keeps the typed amount, and the version it was typed against, while more details load", async () => {
  const newer = { ...saved, amount: { amount: "30.00", currency: "ZMW" }, updatedAt: "2026-01-10T11:00:00.000Z" };
  const { rerender } = render(<Editor />);

  loaded.tags = [{ id: "food" }];
  rerender(<Editor typing={typeAmount} transaction={newer} />);
  loaded.prefs = { lastAccountId: "cash" };
  rerender(<Editor transaction={{ ...newer }} />);
  loaded.tags = [{ id: "food" }, { id: "home" }];
  rerender(<Editor transaction={{ ...newer }} />);
  expect(current.form.getValues("amount")).toBe("40.00");

  await act(async () => { await current.onSubmit(current.form.getValues()); });
  expect(update).toHaveBeenCalledWith(expect.objectContaining({
    id: saved.id, data: expect.objectContaining({ amount: { amount: "40.00", currency: "ZMW" } }),
  }));
  expect(JSON.stringify(update.mock.lastCall)).toContain(saved.updatedAt);
  expect(JSON.stringify(update.mock.lastCall)).not.toContain(newer.updatedAt);
});

/** The amount box itself. `typing` runs right after the form has taken in new details and before it is drawn again. */
function AmountBox({ typing }: { typing?: () => void }) {
  current = useTransactionForm({ transaction: saved, open: true });
  useEffect(() => { typing?.(); }, [typing]);
  return <Controller control={current.form.control} name="amount" render={({ field }) => <input aria-label="Amount" {...field} />} />;
}

it("keeps an amount typed in the box just after the tags arrive", () => {
  const { rerender } = render(<AmountBox />);
  const box = screen.getByLabelText("Amount");
  expect(box).toHaveValue("25");

  loaded.tags = [{ id: "food" }];
  rerender(<AmountBox typing={() => fireEvent.change(box, { target: { value: "40.00" } })} />);

  expect(box).toHaveValue("40.00");
  expect(current.form.getValues()).toMatchObject({ amount: "40.00", tags: ["food"] });
});

it("still shows newly loaded values while nothing has been typed", () => {
  const { rerender } = render(<Editor />);
  rerender(<Editor transaction={{ ...saved, amount: { amount: "30.00", currency: "ZMW" } }} />);
  expect(current.form.getValues("amount")).toBe("30");
});
