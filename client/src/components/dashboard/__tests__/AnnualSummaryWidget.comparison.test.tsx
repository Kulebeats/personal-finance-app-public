/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from "@testing-library/react";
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
const comparison = { incomeChangePct: 0, expensesChangePct: -20, savingsContributionsChangePct: 40, netSavingsChangePct: 0 };
const show = (data: object) => {
  annual.mockReturnValue({ data: { baseCurrency: "ZMW", ...data }, isLoading: false, error: null, refetch: vi.fn() });
  render(<AnnualSummaryWidget />);
  return screen.queryAllByText(/%$/).map((badge) => badge.textContent);
};

afterEach(cleanup);

it("shows a change only for figures last year has something to compare with", () => {
  expect(show({ totals, comparison: { ...comparison, netSavingsChangePct: -15, noBasis: ["income", "netSavings"] } })).toEqual(["-20%"]);
  expect(screen.getByText("ZMW 1200.00")).toBeInTheDocument();
});

it("uses the net savings comparison when only the old savings field lacks a baseline", () => {
  expect(show({ totals, comparison: { ...comparison, netSavingsChangePct: -15, noBasis: ["savingsContributions"] } }))
    .toEqual(["0%", "-20%", "-15%"]);
  const net = within(screen.getByText("Net Savings", { exact: true }).parentElement!);
  expect(net.getByText("+ZMW 900.00", { exact: true })).toBeInTheDocument();
  expect(net.getByText("-15%", { exact: true })).toBeInTheDocument();
  expect(screen.queryByText("ZMW 50.00", { exact: true })).not.toBeInTheDocument();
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
  const net = within(screen.getByText("Net Savings", { exact: true }).parentElement!);
  expect(net.getByText("0%", { exact: true })).toBeInTheDocument();
  cleanup();
  expect(show({ totals })).toEqual([]);
});

it("keeps an older response's amount when only the legacy comparison came back", () => {
  expect(show({ totals, comparison: { ...comparison, netSavingsChangePct: undefined } })).toEqual(["0%", "-20%"]);
  const net = within(screen.getByText("Net Savings", { exact: true }).parentElement!);
  expect(net.getByText("+ZMW 900.00", { exact: true })).toBeInTheDocument();
  expect(net.queryByText(/%$/)).not.toBeInTheDocument();
});

it.each([
  ["null", null], ["NaN", NaN], ["infinite", Infinity], ["a numeric string", "0"],
] as const)("withholds a %s net savings change and keeps the valid comparisons", (_case, netSavingsChangePct) => {
  expect(show({ totals, comparison: { ...comparison, netSavingsChangePct } })).toEqual(["0%", "-20%"]);
  const net = within(screen.getByText("Net Savings", { exact: true }).parentElement!);
  expect(net.getByText("+ZMW 900.00", { exact: true })).toBeInTheDocument();
  expect(net.queryByText(/%$/)).not.toBeInTheDocument();
});

it.each([null, {}, "netSavings"])("withholds changes when the baseline list is malformed (%o)", (noBasis) => {
  expect(show({ totals, comparison: { ...comparison, noBasis } })).toEqual([]);
  expect(screen.getByText("+ZMW 900.00", { exact: true })).toBeInTheDocument();
});
