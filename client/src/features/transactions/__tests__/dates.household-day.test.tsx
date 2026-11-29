import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import type { Transaction } from "@/lib/api";
import { duplicateTransaction } from "../utils/export";
import { GoalTransferForm } from "@/features/goals/components/GoalTransferForm";

// NEW-15: 22:30 UTC on 30 November is 00:30 on 1 December in Lusaka (UTC+2) and
// 17:30 on 30 November in this spec's browser zone (America/New_York).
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

it("NEW-15: a duplicated transaction is dated the household's today, not the browser's", () => {
  const original = { accountId: "cash", name: "Synthetic groceries", date: "2026-11-02", amount: { amount: "12.00", currency: "ZMW" },
    type: "expense", isExcludedFromReports: false, isExcludedFromBudget: false, isPrivate: false } as unknown as Transaction;
  expect(duplicateTransaction(original).date).toBe("2026-12-01");
});

// The selected transfer date is in January, so a label taken from it ("Jan")
// fails too: the label is the household's current month, December.
it("NEW-15: the account picker in a goal transfer labels the household's month, not the browser's or the selected date's", () => {
  const noop = vi.fn();
  render(<GoalTransferForm mode="account-to-goal" onModeChange={noop} goals={[]} accounts={[{ id: "cash", name: "Synthetic cash", type: "cash" }]}
    availableTargets={[]} fromId="cash" onFromChange={noop} toGoalId="" onToGoalChange={noop} amount="" onAmountChange={noop}
    date={new Date(2027, 0, 15)} onDateChange={noop} reason="" onReasonChange={noop} isBudget={false} onBudgetChange={noop} />);
  const label = (text: string) => (_: string, element: Element | null) => element?.textContent === text;
  expect(screen.getAllByText(label("Synthetic cash (Dec)")).length).toBeGreaterThan(0);
  expect(screen.queryAllByText(label("Synthetic cash (Nov)"))).toHaveLength(0);
  expect(screen.queryAllByText(label("Synthetic cash (Jan)"))).toHaveLength(0);
});
