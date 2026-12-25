import { webcrypto } from "node:crypto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Transaction } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import type { TransactionFormValues } from "../form/schema";
import { useTransactionForm } from "./useTransactionForm";

const { create, update, accounts } = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(),
  accounts: [{ id: "dollars", currency: "USD" }, { id: "wallet", currency: "ZMW" }, { id: "cash", currency: "ZMW" }] }));
vi.mock("@/hooks/useTransactions", () => ({
  useCreateTransaction: () => ({}), useUpdateTransaction: () => ({}), useDeleteTransaction: () => ({}),
  useCreateTransfer: () => ({ mutateAsync: create }), useUpdateTransfer: () => ({ mutateAsync: update }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: accounts }) }));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({}) }));
vi.mock("@/hooks/useGoals", () => ({
  useGoals: () => ({}), useLinkTransaction: () => ({}), useTransactionGoalLinks: () => ({}), useUnlinkTransactionFromGoal: () => ({}),
}));
vi.mock("@/hooks/use-settings", () => ({
  useProfile: () => ({ data: { id: "actor" } }),
  useCreateMerchant: () => ({}), useUpdateMerchant: () => ({}), useUserPreferences: () => ({}),
}));
vi.mock("@/hooks/useRecurring", () => ({ useCreateRecurringTransaction: () => ({}) }));
vi.mock("@/hooks", () => ({ useTransactionTags: () => ({}), useSetTransactionTags: () => ({}), useAddTagsToTransaction: () => ({}) }));
vi.mock("@/hooks/useTransactionReceipt", () => ({ useTransactionReceipt: () => ({}) }));
vi.mock("@/hooks/useTransactionAttachments", () => ({ useTransactionAttachments: () => ({ attachments: [], clearAttachments() {} }) }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ currency: "ZMW" }) }));

const transfer = (values: Partial<TransactionFormValues>): TransactionFormValues => ({
  type: "transfer", amount: "10.00", merchantName: "", date: new Date(2026, 10, 10), accountId: "dollars", toAccountId: "wallet",
  tags: [], ownerUserId: null, isPrivate: false, isRecurring: false, ...values,
});

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  const saved = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    get length() { return saved.size; },
    key: (index: number) => Array.from(saved.keys())[index] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
    removeItem: (key: string) => { saved.delete(key); },
    clear: () => { saved.clear(); },
  });
  activateOperationLifetime(createOperationLifetime({ subject: crypto.randomUUID(), household: "household" }));
  create.mockReset().mockResolvedValue({ outflow: { id: "out" }, inflow: { id: "in" }, isDuplicate: false });
  update.mockReset().mockResolvedValue({});
});
afterEach(() => { retireOperationLifetime(); vi.unstubAllGlobals(); });

it("sends nothing between currencies until there is a rate, then sends it as typed", async () => {
  const { result } = renderHook(useTransactionForm, { initialProps: { open: true } });
  const submit = (values: TransactionFormValues) => act(async () => { await result.current.onSubmit(values); });

  await submit(transfer({}));
  expect(create).not.toHaveBeenCalled();
  expect(result.current.form.getFieldState("fxRate").error?.message)
    .toBe("Enter how much 1 USD is worth in ZMW, with up to 8 decimal places.");

  await submit(transfer({ fxRate: "26.12345678" }));
  expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    amount: { amount: "10.00", currency: "USD" }, fxRate: "26.12345678",
  }));
});

it("sends no rate when both accounts hold one currency, even if one was typed before", async () => {
  const { result } = renderHook(useTransactionForm, { initialProps: { open: true } });
  await act(async () => { await result.current.onSubmit(transfer({ accountId: "cash", fxRate: "26.5" })); });
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0][0]).not.toHaveProperty("fxRate");
});

it("keeps the stored rate when another part of the transfer is edited", async () => {
  const stored: Transaction = {
    id: "out", householdId: "household", accountId: "dollars", transferAccountId: "wallet", isTransferIn: false, fxRate: "26.50000000",
    date: "2026-01-10", name: "Transfer", amount: { amount: "10.00", currency: "USD" }, type: "transfer",
    isPending: false, isRecurring: false, isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false,
    createdAt: "2026-01-10T10:00:00.000Z", updatedAt: "2026-01-10T10:00:00.000Z",
  };
  const { result } = renderHook(useTransactionForm, { initialProps: { transaction: stored, open: true } });
  act(() => result.current.form.setValue("amount", "20.00", { shouldDirty: true }));
  await act(async () => { await result.current.onSubmit(result.current.form.getValues()); });
  expect(update).toHaveBeenCalledExactlyOnceWith({ id: "out", data: expect.objectContaining({
    amount: { amount: "20.00", currency: "USD" }, fxRate: "26.5",
  }) });
});
