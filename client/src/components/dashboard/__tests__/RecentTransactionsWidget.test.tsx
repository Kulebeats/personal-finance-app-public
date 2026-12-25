import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import RecentTransactionsWidget from "../RecentTransactionsWidget";
import { useTransactions } from "@/hooks/useTransactions";

vi.mock("@/hooks/useTransactions", () => ({ useTransactions: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) => `${currency} ${value.toFixed(2)}`,
    formatDate: (date: Date) => date.toDateString(),
  }),
}));
vi.mock("@/lib/calendarZone", () => ({
  useCalendarTimeZone: () => "Africa/Lusaka",
  calendarToday: () => "2026-01-02",
  calendarDaysAgo: () => "2026-01-01",
}));

const refetch = vi.fn();
const answer = (value: object) => vi.mocked(useTransactions)
  .mockReturnValue({ isLoading: false, error: null, refetch, ...value } as unknown as ReturnType<typeof useTransactions>);

beforeEach(() => vi.clearAllMocks());

it("asks for the five latest up to today, and shows each in its own currency", () => {
  answer({ data: { transactions: [
    { id: "a", name: "Airtime", date: "2026-01-01", type: "expense", amount: { amount: "5.00", currency: "USD" }, categoryName: "Phone" },
    { id: "b", name: "Rent", date: "2025-12-30", type: "expense", amount: { amount: "900.00", currency: "ZMW" }, categoryName: null },
  ] } });
  render(<RecentTransactionsWidget />);
  // No lower bound, so last year's rows still show in January.
  expect(useTransactions).toHaveBeenCalledWith({ endDate: "2026-01-02", limit: 5 });
  expect(screen.getByRole("button", { name: /^Airtime\s*Yesterday\s*Phone\s*USD -5\.00$/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Rent\s*Dec 30\s*Uncategorized\s*ZMW -900\.00$/ }));
  expect(screen.getByRole("dialog", { name: "Transaction Details" })).toHaveTextContent("ZMW -900.00");
});

it("keeps an opened transaction open when a refresh fails", () => {
  answer({ data: { transactions: [
    { id: "b", name: "Rent", date: "2026-01-02", type: "expense", amount: { amount: "900.00", currency: "ZMW" } },
  ] } });
  const view = render(<RecentTransactionsWidget />);
  fireEvent.click(screen.getByRole("button", { name: /^Rent/ }));
  answer({ data: undefined, error: new Error("offline") });
  view.rerender(<RecentTransactionsWidget />);
  expect(screen.getByRole("dialog", { name: "Transaction Details" })).toHaveTextContent("Rent");
});

it("says the transactions could not be loaded, rather than that there are none", () => {
  answer({ data: undefined, error: new Error("offline") });
  render(<RecentTransactionsWidget />);
  expect(screen.queryByText(/No transactions yet/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /try again/i }));
  expect(refetch).toHaveBeenCalledTimes(1);
});
