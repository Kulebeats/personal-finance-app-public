import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { format } from "date-fns";
import { dateMatchModifiers, type Matcher } from "react-day-picker";
import { useForm, type UseFormReturn } from "react-hook-form";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Form } from "@/components/ui/form";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { buildRecurringTransactionRequest } from "@/lib/recurringTransactionRequest";
import { RecurringSettingsSection } from "./RecurringSettingsSection";
import type { TransactionFormValues } from "./schema";

const endFields = [
  { label: "End Date (Optional)", requestField: "endDate" },
  { label: "Trial End Date", requestField: "trialEndDate" },
] as const;

const calendarDays = [
  [2026, 11, 29], [2026, 11, 30], [2026, 12, 1], [2026, 12, 2], [2026, 12, 3],
] as const;

// Probe the props passed to DayPicker without relying on its locale labels or navigating its month grid.
vi.mock("@/components/ui/calendar", () => ({
  Calendar: ({ disabled, today, defaultMonth, selected, onSelect }: {
    disabled?: Matcher | Matcher[];
    today?: Date;
    defaultMonth?: Date;
    selected?: Date;
    onSelect: (date: Date) => void;
  }) => (
    <div
      data-testid="recurring-calendar"
      data-today={today && format(today, "yyyy-MM-dd")}
      data-opening-month={defaultMonth && format(defaultMonth, "yyyy-MM")}
      data-selected={selected && format(selected, "yyyy-MM-dd")}
    >
      {calendarDays.map(([year, month, day]) => {
        const date = new Date(year, month - 1, day);
        const label = format(date, "yyyy-MM-dd");
        return (
          <button key={label} type="button" disabled={dateMatchModifiers(date, disabled ?? [])} onClick={() => onSelect(date)}>
            {label}
          </button>
        );
      })}
    </div>
  ),
}));

function RecurringForm({ onForm }: { onForm: (form: UseFormReturn<TransactionFormValues>) => void }) {
  const form = useForm<TransactionFormValues>({
    defaultValues: {
      type: "expense", accountId: "fixture-account", amount: "25.00", merchantName: "Subscription",
      date: new Date(2026, 10, 29), isRecurring: true, recurringFrequency: "monthly",
      recurringAmountType: "fixed", recurringIsSubscription: true,
    },
  });
  onForm(form);
  return <Form {...form}><RecurringSettingsSection form={form} isEditMode={false} isTransferMode={false} /></Form>;
}

function mountRecurring() {
  let form!: UseFormReturn<TransactionFormValues>;
  render(<RecurringForm onForm={value => { form = value; }} />);
  return () => buildRecurringTransactionRequest(form.getValues(), { name: "Subscription", currency: "ZMW" });
}

const trigger = (label: string) => screen.getByLabelText(label, { selector: "button" });
const calendar = () => screen.getByTestId("recurring-calendar");
const day = (name: string) => within(calendar()).getByRole("button", { name });

function closeCalendar(label: string) {
  const button = trigger(label);
  if (button.getAttribute("aria-expanded") === "true") fireEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "false");
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // December 1 in Lusaka, November 30 in UTC and in the user's display zone.
  vi.setSystemTime(new Date("2026-11-30T22:30:00Z"));
  setCalendarTimeZone("America/Los_Angeles");
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  await Promise.resolve();
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  await Promise.resolve();
});

it.each(endFields)("$label follows the household day and updates while its picker is open", async ({ label, requestField }) => {
  const request = mountRecurring();
  fireEvent.click(trigger(label));
  expect(calendar()).toHaveAttribute("data-today", "2026-12-01");
  expect(calendar()).toHaveAttribute("data-opening-month", "2026-12");
  expect(day("2026-11-30")).toBeDisabled();
  fireEvent.click(day("2026-11-30"));
  expect(request().recurring[requestField]).toBeUndefined();
  expect(day("2026-12-02")).toBeEnabled();

  // Removing the household zone falls back to UTC even though the display zone is now on December 1.
  await act(async () => {
    setCalendarTimeZone("Asia/Tokyo");
    setHouseholdCalendarTimeZone(null);
  });
  expect(calendar()).toHaveAttribute("data-today", "2026-11-30");
  expect(day("2026-11-29")).toBeDisabled();
  expect(day("2026-12-01")).toBeEnabled();
  expect(request().recurring[requestField]).toBeUndefined();
});

it.each(endFields)("$label refreshes at household midnight without changing its selected day or opening month", ({
  label, requestField,
}) => {
  vi.setSystemTime(new Date("2026-11-29T21:59:00Z"));
  const request = mountRecurring();
  fireEvent.click(trigger(label));
  expect(day("2026-11-30")).toBeEnabled();
  fireEvent.click(day("2026-11-30"));
  expect(request().recurring[requestField]).toBe("2026-11-30");
  closeCalendar(label);

  vi.setSystemTime(new Date("2026-11-30T21:59:00Z"));
  fireEvent.click(trigger(label));
  expect(calendar()).toHaveAttribute("data-today", "2026-11-30");
  closeCalendar(label);

  vi.setSystemTime(new Date("2026-11-30T22:01:00Z"));
  fireEvent.click(trigger(label));
  expect(calendar()).toHaveAttribute("data-today", "2026-12-01");
  expect(calendar()).toHaveAttribute("data-opening-month", "2026-11");
  expect(calendar()).toHaveAttribute("data-selected", "2026-11-30");
  expect(day("2026-11-30")).toBeDisabled();
  expect(day("2026-12-02")).toBeEnabled();
  expect(request().recurring[requestField]).toBe("2026-11-30");
});

it("serializes the picked subscription trial and recurring end as separate local calendar dates", () => {
  const request = mountRecurring();
  const endLabel = "End Date (Optional)";
  fireEvent.click(trigger(endLabel));
  fireEvent.click(day("2026-12-03"));
  closeCalendar(endLabel);

  fireEvent.click(trigger("Trial End Date"));
  fireEvent.click(day("2026-12-02"));
  expect(request()).toMatchObject({
    date: "2026-11-29",
    recurring: {
      startDate: "2026-11-29", isSubscription: true, endDate: "2026-12-03", trialEndDate: "2026-12-02",
    },
  });
});
