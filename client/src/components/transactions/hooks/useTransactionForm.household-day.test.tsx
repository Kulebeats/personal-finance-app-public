import { act, cleanup, renderHook } from "@testing-library/react";
import { format } from "date-fns";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { useTransactionForm } from "./useTransactionForm";
import type { UseTransactionReceiptOptions } from "@/hooks/useTransactionReceipt";
import { parseReceiptText } from "@/lib/receiptParser";

const receipt = vi.hoisted(() => ({ options: null as UseTransactionReceiptOptions | null }));
const accounts = vi.hoisted(() => [
  { id: "kwacha", currency: "ZMW" }, { id: "sterling", currency: "GBP" },
]);

// NEW-15: 22:30 UTC on 30 November is 00:30 on 1 December in Lusaka (UTC+2) and
// 17:30 on 30 November in this spec's browser zone (America/New_York).
vi.mock("@/hooks/useTransactions", () => ({
  useCreateTransaction: () => ({}), useUpdateTransaction: () => ({}), useDeleteTransaction: () => ({}),
  useCreateTransfer: () => ({}), useUpdateTransfer: () => ({}),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: accounts }) }));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({}) }));
vi.mock("@/hooks/useGoals", () => ({
  useGoals: () => ({}), useLinkTransaction: () => ({}), useTransactionGoalLinks: () => ({}),
  useUnlinkTransactionFromGoal: () => ({}),
}));
vi.mock("@/hooks/use-settings", () => ({
  useProfile: () => ({ data: { id: "actor" } }),
  useCreateMerchant: () => ({}), useUpdateMerchant: () => ({ mutate() {} }), useUserPreferences: () => ({}),
}));
vi.mock("@/hooks/useRecurring", () => ({ useCreateRecurringTransaction: () => ({}) }));
vi.mock("@/hooks", () => ({ useTransactionTags: () => ({}), useSetTransactionTags: () => ({}), useAddTagsToTransaction: () => ({}) }));
vi.mock("@/hooks/useTransactionReceipt", () => ({
  useTransactionReceipt: (options: UseTransactionReceiptOptions) => {
    receipt.options = options;
    return { captureReceiptLink: () => undefined };
  },
}));
vi.mock("@/hooks/useTransactionAttachments", () => ({ useTransactionAttachments: () => ({ attachments: [], clearAttachments() {}, uploadAll() {} }) }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ currency: "ZMW" }) }));

async function setZones(household: string | null, display: string | null) {
  setHouseholdCalendarTimeZone(household); setCalendarTimeZone(display);
  await Promise.resolve(); // subscribers hear of it in a microtask
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T22:30:00Z"));
  await setZones("Africa/Lusaka", null);
});
afterEach(async () => { cleanup(); vi.useRealTimers(); await setZones(null, null); });

it("NEW-15: a new transaction defaults its date to the household's today, not the browser's", () => {
  const { result } = renderHook(useTransactionForm, { initialProps: { open: true } });
  expect(format(result.current.form.getValues("date"), "yyyy-MM-dd")).toBe("2026-12-01");
});

it.each(["kwacha", "stale-account", ""])("withholds foreign and unconfirmed receipt amounts on account %s", (accountId) => {
  const { result } = renderHook(useTransactionForm, { initialProps: { open: true } });
  act(() => {
    result.current.form.setValue("accountId", accountId);
    receipt.options?.onAutofill?.(parseReceiptText("SHOP\nAmount paid GBP 980"));
  });
  expect(result.current.form.getValues("amount")).toBe("");
});

it("preserves the scanned calendar day west of UTC and clears the prefill when the account changes currency", () => {
  const { result } = renderHook(useTransactionForm, { initialProps: { open: true } });
  act(() => {
    result.current.form.setValue("accountId", "sterling");
    receipt.options?.onAutofill?.(parseReceiptText("SHOP\n2026-11-25\nAmount paid GBP 980"));
  });
  expect(result.current.form.getValues("amount")).toBe("980.00");
  expect(format(result.current.form.getValues("date"), "yyyy-MM-dd")).toBe("2026-11-25");

  act(() => result.current.form.setValue("accountId", "kwacha"));
  expect(result.current.form.getValues("amount")).toBe("");
  expect(result.current.form.getFieldState("amount").error?.message).toMatch(/GBP/);
  act(() => result.current.form.setValue("amount", "980.00", { shouldDirty: true }));
  expect(result.current.form.getValues("amount")).toBe("980.00");
});

it("keeps a manually edited amount and clears a replaced receipt's unchanged prefill", () => {
  const { result } = renderHook(useTransactionForm, { initialProps: { open: true } });
  act(() => {
    result.current.form.setValue("accountId", "sterling");
    receipt.options?.onAutofill?.(parseReceiptText("SHOP\nAmount paid GBP 980"));
    receipt.options?.onSelectionChange?.();
  });
  expect(result.current.form.getValues("amount")).toBe("");

  act(() => {
    receipt.options?.onAutofill?.(parseReceiptText("SHOP\nAmount paid GBP 980"));
    result.current.form.setValue("amount", "501.00", { shouldDirty: true });
    receipt.options?.onSelectionChange?.();
  });
  expect(result.current.form.getValues("amount")).toBe("501.00");
});
