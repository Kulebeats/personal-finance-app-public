import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { usePensionContributions, usePensionHoldings } from "@/hooks/useInvestments";
import { PensionDashboard } from "../PensionDashboard";

vi.mock("@/hooks/useInvestments", () => ({ usePensionHoldings: vi.fn(), usePensionContributions: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) => `${currency} ${value.toFixed(2)}`,
    formatDate: (value: Date) => `${value.getDate()}/${value.getMonth() + 1}/${value.getFullYear()}`,
  }),
}));

const pension = (id: string, providerName: string, currency: string, currentBalance: string | null, projectedRetirementDate: string | null = null) =>
  ({ id, providerName, currency, currentBalance, projectedRetirementDate, pensionType: "private", accountNumber: null });
const answer = (value: object) => vi.mocked(usePensionHoldings)
  .mockReturnValue({ isLoading: false, isError: false, ...value } as unknown as ReturnType<typeof usePensionHoldings>);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(usePensionContributions)
    .mockReturnValue({ data: [], isLoading: false } as unknown as ReturnType<typeof usePensionContributions>);
});

it("totals each currency on its own and claims nothing about retirement progress", () => {
  answer({ data: [
    pension("one", "NAPSA", "ZMW", "1000.10", "2050-06-01"),
    pension("two", "NAPSA", "ZMW", "2000.20"),
    pension("three", "Overseas fund", "USD", "50.00"),
    pension("four", "New scheme", "GBP", null),
  ] });
  render(<PensionDashboard />);
  expect(screen.getByText("ZMW 3000.30")).toBeInTheDocument();
  expect(screen.getAllByText("USD 50.00")).toHaveLength(2);
  expect(screen.getByText("Balance not recorded")).toBeInTheDocument();
  expect(screen.getByText("Expected retirement: 1/6/2050")).toBeInTheDocument();
  expect(screen.queryByText("On Track")).not.toBeInTheDocument();
  expect(screen.queryByText("Retirement Projection")).not.toBeInTheDocument();
});

it("lets the keyboard choose whose contributions are shown", async () => {
  answer({ data: [pension("one", "NAPSA", "ZMW", "1.00"), pension("two", "Overseas fund", "USD", "2.00")] });
  render(<PensionDashboard />);
  expect(screen.getByRole("button", { name: /NAPSA/ })).toHaveAttribute("aria-pressed", "true");
  screen.getByRole("button", { name: /Overseas fund/ }).focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(screen.getByRole("button", { name: /Overseas fund/ })).toHaveAttribute("aria-pressed", "true");
  expect(usePensionContributions).toHaveBeenLastCalledWith("two");
  expect(screen.getByText("Overseas fund, in USD")).toBeInTheDocument();
});

it("says the pensions could not be loaded, rather than showing none", () => {
  answer({ data: undefined, isError: true });
  render(<PensionDashboard />);
  expect(screen.getByRole("alert")).toHaveTextContent("Your pensions could not be loaded.");
  expect(screen.queryByText("No pension holdings added yet.")).not.toBeInTheDocument();
});
