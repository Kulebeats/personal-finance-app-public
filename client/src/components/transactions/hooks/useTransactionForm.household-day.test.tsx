import { cleanup, renderHook } from "@testing-library/react";
import { format } from "date-fns";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { useTransactionForm } from "./useTransactionForm";

// NEW-15: 22:30 UTC on 30 November is 00:30 on 1 December in Lusaka (UTC+2) and
// 17:30 on 30 November in this spec's browser zone (America/New_York).
vi.mock("@/hooks/useTransactions", () => ({
  useCreateTransaction: () => ({}), useUpdateTransaction: () => ({}), useDeleteTransaction: () => ({}),
  useCreateTransfer: () => ({}), useUpdateTransfer: () => ({}),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: [] }) }));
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
vi.mock("@/hooks/useTransactionReceipt", () => ({ useTransactionReceipt: () => ({ captureReceiptLink: () => undefined }) }));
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
