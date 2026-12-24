/** @vitest-environment jsdom */
// OPS-006: with a USD display currency, each bill prints in its own proven
// currency and the total appears only when the server could prove one.
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { UpcomingBill, UpcomingBillsData, WeeklyRecapData } from "@shared/weekly-recap";
import RecurringStep from "../steps/RecurringStep";

const state = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("../WeeklyRecapContext", () => ({
  useWeeklyRecap: () => ({
    data: state.data, isChecking: false,
    nextStep: vi.fn(), prevStep: vi.fn(), submitStepFeedback: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { theme: "light", currency: "USD", numberFormat: "US" }, isLoading: false }),
}));

const power: UpcomingBill = { id: "power", name: "Power", amount: 250, amountMoney: { amount: "250.00", currency: "ZMW" },
  amountType: "fixed", dueDate: "2026-11-25", frequency: "monthly" };
const unproven: UpcomingBill = { ...power, id: "rent", name: "Rent", amount: 1200, amountMoney: null };

function show(upcomingBills?: UpcomingBillsData, recurring: WeeklyRecapData["recurring"] = null) {
  state.data = { upcomingBills, recurring };
  return render(<SettingsProvider><RecurringStep /></SettingsProvider>).container;
}

it("prints a ZMW bill and its total in ZMW for a viewer whose display currency is USD", () => {
  const water: UpcomingBill = { ...power, id: "water", name: "Water", amount: 75.5,
    amountMoney: { amount: "75.50", currency: "ZMW" }, amountType: "variable" };
  const page = show({ upcoming: [power, water], count: 2,
    totalMoney: { amount: "325.50", currency: "ZMW" }, totalIsEstimate: true });

  expect(screen.getByText("K250.00")).toBeInTheDocument();
  expect(screen.getByText("Estimated K75.50")).toBeInTheDocument();
  expect(screen.getByText("Estimated Total Upcoming")).toBeInTheDocument();
  expect(screen.getByText("K325.50")).toBeInTheDocument();
  expect(page).not.toHaveTextContent("$");
});

it("says a bill's currency is unrecorded and withholds the total instead of using the display currency", () => {
  const page = show({ upcoming: [power, unproven], count: 2, totalMoney: null,
    totalUnavailableReason: "CURRENCY_UNRECORDED" });

  expect(screen.getByText("K250.00")).toBeInTheDocument();
  expect(screen.getByText("1,200.00 (currency unrecorded)")).toBeInTheDocument();
  expect(screen.getByText("Total unavailable because bill currency was not recorded")).toBeInTheDocument();
  expect(page).not.toHaveTextContent("$");
});

it("hides the figures, and keeps its controls, when an older server sends only the old field", () => {
  const { amountMoney: _money, amountType: _type, ...oldBill } = power;
  const page = show(undefined, { upcoming: [oldBill], count: 1, totalAmount: 250 });

  expect(screen.getByText("Figures are hidden until your current access is confirmed.")).toBeInTheDocument();
  expect(page).not.toHaveTextContent("250");
  expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
});
