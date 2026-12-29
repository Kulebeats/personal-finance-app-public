import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReportsSpendingTrendResponse } from "@shared/reports";
import DashboardSpendingWidget from "../DashboardSpendingWidget";

// Mock the hooks
const mockRefetch = vi.fn();
vi.mock("@/hooks/use-reports", () => ({
  useReportsSpendingTrend: vi.fn(() => ({
    data: null,
    isLoading: true,
    error: null,
    refetch: mockRefetch,
  })),
  useCurrentMonthRange: vi.fn(() => ({
    from: "2026-01-01",
    to: "2026-01-31",
  })),
  useLastNMonthsRange: vi.fn(() => ({
    from: "2025-11-01",
    to: "2026-01-31",
  })),
  useCurrentYearRange: vi.fn(() => ({
    from: "2026-01-01",
    to: "2026-12-31",
    year: 2026,
  })),
}));

vi.mock("@/contexts/SettingsContext", async () => {
  const { formatCurrency } = await import("@/lib/format");
  return { useFormatters: () => ({
    formatCurrency: (value: number | `${number}`, currency = "ZMW") => formatCurrency(value, currency, "US"),
  }) };
});

// Get the mocked hook for manipulation in tests
import { useReportsSpendingTrend } from "@/hooks/use-reports";
const mockedUseReportsSpendingTrend = vi.mocked(useReportsSpendingTrend);

const money = (amount: string) => ({ amount, currency: "USD" });

function showReport(current: string, series: ReportsSpendingTrendResponse["series"], previous?: string) {
  const data: ReportsSpendingTrendResponse = {
    range: { from: "2026-01-01", to: "2026-01-31", interval: "day", baseCurrency: "USD" },
    compare: "previous_period",
    totals: { current: money(current), ...(previous === undefined ? {} : { previous: money(previous) }) },
    series,
  };
  mockedUseReportsSpendingTrend.mockReturnValue({
    data, isLoading: false, error: null, refetch: mockRefetch, status: "success", fetchStatus: "idle",
  } as unknown as ReturnType<typeof useReportsSpendingTrend>);
}

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe("DashboardSpendingWidget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders loading state", () => {
    mockedUseReportsSpendingTrend.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      refetch: mockRefetch,
    } as unknown as ReturnType<typeof useReportsSpendingTrend>);

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    expect(document.querySelector(".animate-spin")).toBeInTheDocument();
  });

  it("renders error state with retry button", () => {
    mockedUseReportsSpendingTrend.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Network error"),
      refetch: mockRefetch,
    } as unknown as ReturnType<typeof useReportsSpendingTrend>);

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    expect(screen.getByText("Unable to load spending trend")).toBeInTheDocument();
    expect(screen.getByText("We couldn't fetch this report.")).toBeInTheDocument();

    const retryButton = screen.getByRole("button", { name: /try again/i });
    fireEvent.click(retryButton);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("renders empty state when no data", () => {
    showReport("0.00", [], "0.00");

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    expect(screen.getByText("No spending data for this period.")).toBeInTheDocument();
  });

  it("renders chart with data and handles MoneyDto correctly", () => {
    showReport("3501.25", [
      { date: "2026-01-15", current: money("1500.50"), previous: money("1200.00") },
      { date: "2026-01-22", current: money("2000.75"), previous: money("1800.00") },
    ], "3000.00");

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    // Check that the title and total are displayed
    expect(screen.getByText("Spending")).toBeInTheDocument();
    expect(screen.getByText("$3,501.25")).toBeInTheDocument();
  });

  it("offers a spending period control", () => {
    showReport("1500.00", [{ date: "2026-01-15", current: money("1500.00") }], "0.00");

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    // Should display the current range
    expect(screen.getByText("Spending")).toBeInTheDocument();

    expect(screen.getByRole("combobox", { name: "Spending period" })).toHaveTextContent("This month");
  });

  it("offers comparison and shows both known series", () => {
    showReport("1500.00", [
      { date: "2026-01-15", current: money("1500.00"), previous: money("1200.00") },
    ], "1200.00");

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    // Should display comparison legend when previous data is present
    expect(screen.getByText("Previous period")).toBeInTheDocument();
    expect(screen.getByText("Selected period")).toBeInTheDocument();

    // Verify comparison selector is present
    const compareSelects = screen.getAllByRole("combobox");
    expect(compareSelects.length).toBe(2);
    expect(screen.getByRole("combobox", { name: "Compare with" })).toBeInTheDocument();
  });

  it("handles date parsing correctly for different formats", () => {
    showReport("300.00", [
      { date: "2026-01-15", current: money("100.00") },
      { date: "2026-01-16T00:00:00Z", current: money("200.00") },
    ], "0.00");

    render(<DashboardSpendingWidget />, { wrapper: createWrapper() });

    // Should render without errors
    expect(screen.getByText("Spending")).toBeInTheDocument();
  });
});
