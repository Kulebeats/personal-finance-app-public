import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import SpendingWidget from "../SpendingWidget";

// Mock the hooks
const mockRefetch = vi.fn();
vi.mock("@/hooks/use-reports", () => ({
  useCurrentMonthRange: () => ({
    from: "2026-01-01",
    to: "2026-01-31",
  }),
  useReportsSpendingBreakdown: vi.fn(() => ({
    data: null,
    isLoading: true,
    error: null,
    refetch: mockRefetch,
  })),
}));

vi.mock("@/contexts/SettingsContext", async () => {
  const { formatCurrency } = await import("@/lib/format");
  return { useFormatters: () => ({ formatCurrency: (amount: number | `${number}`, currency = "ZMW") =>
    formatCurrency(amount, currency, "US") }) };
});

// Get the mocked hook for manipulation in tests
import { useReportsSpendingBreakdown } from "@/hooks/use-reports";
const mockedUseReportsSpendingBreakdown = vi.mocked(useReportsSpendingBreakdown);

function mockBreakdown(total: string, rows: { label: string; amount: string; percent: number; color?: string }[]) {
  const usd = (amount: string) => ({ amount, currency: "USD" });
  const data: ReportsSpendingBreakdownResponse = {
    range: { from: "2026-01-01", to: "2026-01-31", baseCurrency: "USD" },
    groupBy: "categoryGroup",
    total: usd(total),
    items: rows.map(({ label, amount, percent, color }) => ({ id: label, entityId: label, entityType: "categoryGroup",
      label, value: usd(amount), percent, color })),
  };
  mockedUseReportsSpendingBreakdown.mockReturnValue({
    data, isLoading: false, error: null, refetch: mockRefetch,
  } as unknown as ReturnType<typeof useReportsSpendingBreakdown>);
}

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe("SpendingWidget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders loading state", () => {
    mockedUseReportsSpendingBreakdown.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      refetch: mockRefetch,
    } as unknown as ReturnType<typeof useReportsSpendingBreakdown>);

    render(<SpendingWidget />, { wrapper: createWrapper() });

    // Should show loading spinner
    expect(document.querySelector(".animate-spin")).toBeInTheDocument();
  });

  it("renders error state with retry button", () => {
    mockedUseReportsSpendingBreakdown.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: mockRefetch,
    } as unknown as ReturnType<typeof useReportsSpendingBreakdown>);

    render(<SpendingWidget />, { wrapper: createWrapper() });

    // Should show error message
    expect(screen.getByText("Unable to load categories")).toBeInTheDocument();
    expect(screen.getByText("Failed to fetch spending breakdown.")).toBeInTheDocument();

    // Should have retry button
    const retryButton = screen.getByRole("button", { name: /try again/i });
    expect(retryButton).toBeInTheDocument();

    // Click retry should call refetch
    fireEvent.click(retryButton);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("renders spending breakdown data correctly", () => {
    mockBreakdown("2500.00", [
      { label: "Groceries", amount: "800.00", percent: 32, color: "#3b82f6" },
      { label: "Transportation", amount: "500.00", percent: 20, color: "#10b981" },
      { label: "Entertainment", amount: "400.00", percent: 16, color: "#f59e0b" },
      { label: "Utilities", amount: "300.00", percent: 12, color: "#8b5cf6" },
      { label: "Other", amount: "500.00", percent: 20, color: "#64748b" },
    ]);

    render(<SpendingWidget />, { wrapper: createWrapper() });

    // Should display title
    expect(screen.getByText("Top Categories")).toBeInTheDocument();

    // Should display total spending
    expect(screen.getByText("$2,500.00")).toBeInTheDocument();
    expect(screen.getByText("Total")).toBeInTheDocument();

    // Should display top 3 categories in legend
    expect(screen.getByText("Groceries")).toBeInTheDocument();
    expect(screen.getByText("Transportation")).toBeInTheDocument();
    expect(screen.getByText("Entertainment")).toBeInTheDocument();

    // Should display formatted amounts
    expect(screen.getByText("$800.00")).toBeInTheDocument();
    expect(screen.getByText("$500.00")).toBeInTheDocument();
    expect(screen.getByText("$400.00")).toBeInTheDocument();
  });

  it("handles empty data gracefully", () => {
    mockBreakdown("0.00", []);

    render(<SpendingWidget />, { wrapper: createWrapper() });

    // Should display zero total
    expect(screen.getByText("$0.00")).toBeInTheDocument();
  });

  it("uses fallback colors when item color is not provided", () => {
    mockBreakdown("1000.00", [
      { label: "Category A", amount: "500.00", percent: 50 },
      { label: "Category B", amount: "500.00", percent: 50 },
    ]);

    render(<SpendingWidget />, { wrapper: createWrapper() });

    // Should render without errors using fallback colors
    expect(screen.getByText("Category A")).toBeInTheDocument();
    expect(screen.getByText("Category B")).toBeInTheDocument();
  });
});
