/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import AnnualSummaryWidget from "../AnnualSummaryWidget";

const annual = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-reports", () => ({ useReportsAnnual: annual }));
vi.mock("@/lib/calendarZone", () => ({ useCalendarYearMonth: () => ({ year: 2026, month: 5 }) }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ formatCurrency: (amount: number | `${number}`, currency = "ZMW") =>
    `${currency} ${typeof amount === "number" ? amount.toFixed(2) : amount}` }),
}));

const money = (amount: string) => ({ amount, currency: "ZMW" });
const totals = { income: money("1200.00"), expenses: money("300.00"), savingsContributions: money("50.00"),
  netSavings: money("900.00") };
const comparison = { incomeChangePct: 0, expensesChangePct: -20, savingsContributionsChangePct: 0 };
const show = (data: object) => {
  annual.mockReturnValue({ data: { baseCurrency: "ZMW", ...data }, isLoading: false, error: null, refetch: vi.fn() });
  render(<AnnualSummaryWidget />);
  return screen.queryAllByText(/%$/).map((badge) => badge.textContent);
};

afterEach(cleanup);

it("shows a change only for figures last year has something to compare with", () => {
  expect(show({ totals, comparison: { ...comparison, noBasis: ["income", "savingsContributions"] } })).toEqual(["-20%"]);
  expect(screen.getByText("ZMW 1200.00")).toBeInTheDocument();
});

it("names the days it compares with, and stays quiet when an older server does not say", () => {
  const compared = (from: string, to: string) => {
    cleanup();
    show({ totals, comparison: { ...comparison, previousRange: { from, to } } });
    return screen.getByText(/^Changes compare with/).textContent;
  };
  expect(compared("2025-01-01", "2025-05-28")).toBe("Changes compare with 1 Jan to 28 May 2025");
  expect(compared("2025-01-01", "2025-01-01")).toBe("Changes compare with 1 Jan 2025");
  expect(compared("2025-01-01", "2025-12-31")).toBe("Changes compare with all of 2025");
  cleanup();
  show({ totals, comparison });
  expect(screen.queryByText(/^Changes compare with/)).not.toBeInTheDocument();
});

it("still shows a real 0%, and nothing when no comparison came back", () => {
  expect(show({ totals, comparison: { ...comparison, noBasis: [] } })).toEqual(["0%", "-20%", "0%"]);
  cleanup();
  expect(show({ totals })).toEqual([]);
});
