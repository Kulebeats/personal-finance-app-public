import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useAvailableFunds } from "@/hooks/useGoals";
import { AvailableFundsDashboard } from "../components/AvailableFundsDashboard";

vi.mock("@/hooks/useGoals", () => ({ useAvailableFunds: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ formatCurrency: (value: number, currency: string) => `${currency} ${value.toFixed(2)}` }),
}));

const money = (amount: string, currency: string) => ({ amount, currency });
const row = (accountName: string, currency: string, balance: string, assigned: string, available: string) => ({
  accountId: accountName, accountName, currency, balance: money(balance, currency),
  assignedAmount: money(assigned, currency), availableAmount: money(available, currency),
});
const answer = (value: object) => vi.mocked(useAvailableFunds)
  .mockReturnValue({ isLoading: false, isError: false, ...value } as unknown as ReturnType<typeof useAvailableFunds>);

beforeEach(() => vi.clearAllMocks());

it("totals each currency on its own and shows every account in its own currency", () => {
  answer({ data: [
    row("Wallet", "ZMW", "100.10", "0.00", "100.10"),
    row("Dollars", "USD", "50.00", "20.00", "30.00"),
    row("Savings", "ZMW", "200.20", "0.00", "200.20"),
  ] });
  render(<AvailableFundsDashboard />);
  expect(screen.getByText("ZMW 300.30")).toBeInTheDocument();
  expect(screen.getByText("USD 30.00")).toBeInTheDocument();
  expect(screen.getByText("Total available in each currency")).toBeInTheDocument();
  expect(screen.getByText("Balance: USD 50.00")).toBeInTheDocument();
  expect(screen.getByText("Assigned USD 20.00")).toBeInTheDocument();
  expect(screen.getByText("USD 30.00 available")).toBeInTheDocument();
});

it("says the funds could not be loaded, rather than showing none", () => {
  answer({ data: undefined, isError: true });
  render(<AvailableFundsDashboard />);
  expect(screen.getByRole("alert")).toHaveTextContent("Available funds could not be loaded.");
  expect(screen.queryByText("No account balances available yet.")).not.toBeInTheDocument();
});
