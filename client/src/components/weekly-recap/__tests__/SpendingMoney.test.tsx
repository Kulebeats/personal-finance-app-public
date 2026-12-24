/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { WeeklyRecapData } from "@shared/weekly-recap";
import SpendingStep from "../steps/SpendingStep";

const spending = {
  total: 125_000_000_000_000.02,
  totalMoney: { amount: "125000000000000.01", currency: "ZAR" },
  topCategories: [
    {
      categoryId: "groceries",
      name: "Groceries",
      amount: 80_000_000_000_000.05,
      amountMoney: { amount: "80000000000000.04", currency: "ZAR" },
      percent: 64,
    },
  ],
  hasData: true,
  changePercent: 25,
  trend: [],
};

const data = {
  weekStart: "2026-11-16",
  weekEnd: "2026-11-22",
  netWorth: {
    status: "partial",
    currency: "GBP",
    current: 900,
    currentMoney: { amount: "900.00", currency: "GBP" },
    asOf: "2026-11-20",
    previous: null,
    change: null,
    changePercent: null,
    series: [],
    trend: null,
  },
  spending,
  upcomingBills: { upcoming: [], count: 0, totalMoney: null },
  recurring: { upcoming: [], count: 0, totalAmount: 0 },
  sections: { goals: true, recurring: false },
} satisfies WeeklyRecapData;

vi.mock("../WeeklyRecapContext", () => ({
  useWeeklyRecap: () => ({
    data,
    isChecking: false,
    nextStep: vi.fn(),
    prevStep: vi.fn(),
    submitStepFeedback: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({
    data: { theme: "light", currency: "USD", numberFormat: "US" },
    isLoading: false,
  }),
}));
vi.mock("../components/WeeklyChart", () => ({ default: () => null }));

it("renders the exact weekly spending total and category in their reported currency", () => {
  render(<SettingsProvider><SpendingStep /></SettingsProvider>);

  expect(screen.getByRole("heading", { name: "Weekly Spending" })).toBeInTheDocument();
  expect(screen.getByText("Groceries")).toBeInTheDocument();
  // Locate both amounts by magnitude before checking their cents and currency.
  const total = screen.getByText(/125(?:[,.\s]?000){4}/);
  const categoryAmount = screen.getByText(/80(?:[,.\s]?000){4}/);

  expect.soft(total, "exact weekly spending total in ZAR").toHaveTextContent(/^(?:R|ZAR)\s*125,000,000,000,000\.01$/);
  expect.soft(categoryAmount, "exact category spending in ZAR").toHaveTextContent(/^(?:R|ZAR)\s*80,000,000,000,000\.04$/);
});
