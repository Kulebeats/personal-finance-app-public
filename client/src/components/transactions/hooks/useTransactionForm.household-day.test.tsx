import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { format } from "date-fns";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Form } from "@/components/ui/form";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { TransactionAmountDateFields } from "../form/TransactionAmountDateFields";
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

const localPickerDates = [
  ["1899-12-31", 1899, 12, 31],
  ["1899-12-31 evening", 1899, 12, 31, 23, 59],
  ["1900-01-01", 1900, 1, 1],
  ["2026-11-29", 2026, 11, 29],
  ["2026-11-30", 2026, 11, 30],
  ["2026-12-01", 2026, 12, 1],
  ["2026-12-02", 2026, 12, 2],
] as const;

// Evaluate the mounted field's actual Calendar predicate at render, including dates outside the visible month.
vi.mock("@/components/ui/calendar", () => ({
  Calendar: ({ disabled, onSelect, today, defaultMonth }: {
    disabled: (date: Date) => boolean;
    onSelect: (date: Date) => void;
    today?: Date;
    defaultMonth?: Date;
  }) => (
    <div data-testid="transaction-calendar"
      data-today={today && format(today, "yyyy-MM-dd")}
      data-default-month={defaultMonth && format(defaultMonth, "yyyy-MM")}>
      {localPickerDates.map(([label, year, month, day, hour = 0, minute = 0]) => {
        const date = new Date(year, month - 1, day, hour, minute);
        return <button key={label} type="button" disabled={disabled(date)} onClick={() => onSelect(date)}>{label}</button>;
      })}
    </div>
  ),
}));

function TransactionDatePicker() {
  const { form } = useTransactionForm({ open: true });
  return (
    <Form {...form}>
      <TransactionAmountDateFields form={form} currency="ZMW" type="expense" />
    </Form>
  );
}

const dateTrigger = () => screen.getByLabelText("Date", { selector: "button" });
const dayButton = (day: string) => screen.getByRole("button", { name: day });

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

it("lets the picker select Lusaka's today while the browser is still on the previous day", () => {
  render(<TransactionDatePicker />);
  expect(dateTrigger()).toHaveTextContent(format(new Date(2026, 11, 1), "PPP"));
  fireEvent.click(dateTrigger());
  const calendar = screen.getByTestId("transaction-calendar");
  expect(calendar).toHaveAttribute("data-today", "2026-12-01");
  expect(calendar).toHaveAttribute("data-default-month", "2026-12");
  expect(dayButton("2026-11-30")).toBeEnabled();
  expect(dayButton("2026-12-01")).toBeEnabled();
  expect(dayButton("2026-12-02")).toBeDisabled();
});

it("disables New York's today while the household in Los Angeles is still on the previous day", async () => {
  vi.setSystemTime(new Date("2026-12-01T06:30:00Z"));
  await setZones("America/Los_Angeles", "America/New_York");
  render(<TransactionDatePicker />);
  expect(dateTrigger()).toHaveTextContent(format(new Date(2026, 10, 30), "PPP"));
  fireEvent.click(dateTrigger());
  expect(dayButton("2026-11-30")).toBeEnabled();
  expect(dayButton("2026-12-01")).toBeDisabled();
});

it("uses UTC for households without a zone even when the browser and display calendars are a day behind", async () => {
  vi.setSystemTime(new Date("2026-12-01T01:30:00Z"));
  await setZones(null, "America/Los_Angeles");
  render(<TransactionDatePicker />);
  expect(dateTrigger()).toHaveTextContent(format(new Date(2026, 11, 1), "PPP"));
  fireEvent.click(dateTrigger());
  expect(dayButton("2026-12-01")).toBeEnabled();
  expect(dayButton("2026-12-02")).toBeDisabled();
});

it("allows the exact local lower date and disables the prior day", () => {
  render(<TransactionDatePicker />);
  fireEvent.click(dateTrigger());
  expect(dayButton("1899-12-31")).toBeDisabled();
  expect(dayButton("1899-12-31 evening")).toBeDisabled();
  expect(dayButton("1900-01-01")).toBeEnabled();
});

it("updates the open picker's cutoff when the household zone changes and keeps the chosen date", async () => {
  vi.setSystemTime(new Date("2026-11-30T21:59:00Z"));
  render(<TransactionDatePicker />);
  vi.setSystemTime(new Date("2026-11-30T22:01:00Z"));
  fireEvent.click(dateTrigger());
  expect(dayButton("2026-12-01")).toBeEnabled();
  fireEvent.click(dayButton("2026-12-01"));

  await act(async () => { await setZones("UTC", null); });
  expect(dayButton("2026-11-30")).toBeEnabled();
  expect(dayButton("2026-12-01")).toBeDisabled();
  expect(dateTrigger()).toHaveTextContent(format(new Date(2026, 11, 1), "PPP"));
});

it("refreshes the cutoff when the picker reopens after household midnight without replacing the chosen date", () => {
  vi.setSystemTime(new Date("2026-11-30T21:59:00Z"));
  render(<TransactionDatePicker />);
  fireEvent.click(dateTrigger());
  expect(screen.getByTestId("transaction-calendar")).toHaveAttribute("data-today", "2026-11-30");
  expect(dayButton("2026-12-01")).toBeDisabled();
  fireEvent.click(dayButton("2026-11-29"));
  fireEvent.click(dateTrigger());
  expect(dateTrigger()).toHaveAttribute("aria-expanded", "false");

  vi.setSystemTime(new Date("2026-11-30T22:01:00Z"));
  fireEvent.click(dateTrigger());
  const calendar = screen.getByTestId("transaction-calendar");
  expect(calendar).toHaveAttribute("data-today", "2026-12-01");
  expect(calendar).toHaveAttribute("data-default-month", "2026-11");
  expect(dayButton("2026-12-01")).toBeEnabled();
  expect(dayButton("2026-12-02")).toBeDisabled();
  expect(dateTrigger()).toHaveTextContent(format(new Date(2026, 10, 29), "PPP"));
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
