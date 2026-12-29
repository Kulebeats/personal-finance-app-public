import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReportsNetWorthResponse } from "@shared/reports";
import NetWorthWidget from "../NetWorthWidget";

// Mock the hooks
const mockRefetch = vi.fn();
vi.mock("@/hooks/use-reports", () => ({
  useCurrentYearRange: () => ({
    from: "2026-01-01",
    to: "2026-12-31",
  }),
  useReportsNetWorth: vi.fn(() => ({
    data: null,
    isLoading: true,
    error: null,
    refetch: mockRefetch,
  })),
}));

vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    formatCurrency: (val: `${number}`, currency: string) => {
      expect(currency).toBe("USD");
      return `$${new Intl.NumberFormat("en-US").format(val)}`;
    },
  }),
}));

// Get the mocked hook for manipulation in tests
import { useReportsNetWorth } from "@/hooks/use-reports";
const mockedUseReportsNetWorth = vi.mocked(useReportsNetWorth);

function report(amount: string, history: Array<[string, string]>): ReportsNetWorthResponse {
  const money = (value: string) => ({ amount: value, currency: "USD" });
  const date = history[history.length - 1]?.[0] ?? "2026-01-01";
  return {
    range: { from: "2026-01-01", to: "2026-12-31", interval: "month", baseCurrency: "USD" },
    latest: { date, netWorth: money(amount), assets: money(amount), liabilities: money("0.00") },
    series: history.length ? [{ id: "Net Worth", data: history.map(([x, y]) => ({ x, y: money(y) })) }] : [],
  };
}

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe("NetWorthWidget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders loading state", () => {
    mockedUseReportsNetWorth.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      refetch: mockRefetch,
      isFetching: false,
      dataUpdatedAt: 0,
    } as unknown as ReturnType<typeof useReportsNetWorth>);

    render(<NetWorthWidget />, { wrapper: createWrapper() });

    // Should show loading spinner
    expect(document.querySelector(".animate-spin")).toBeInTheDocument();
  });

  it("renders error state with retry button", async () => {
    mockedUseReportsNetWorth.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: mockRefetch,
      isFetching: false,
      dataUpdatedAt: 0,
    } as unknown as ReturnType<typeof useReportsNetWorth>);

    render(<NetWorthWidget />, { wrapper: createWrapper() });

    // Should show error message
    expect(screen.getByText("Unable to load net worth")).toBeInTheDocument();
    expect(screen.getByText("Failed to fetch your net worth data.")).toBeInTheDocument();

    // Should have retry button
    const retryButton = screen.getByRole("button", { name: /try again/i });
    expect(retryButton).toBeInTheDocument();

    // Click retry should call refetch
    fireEvent.click(retryButton);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("renders net worth data correctly", () => {
    const mockData = report("50000.00", [
      ["2026-01-01", "40000.00"], ["2026-02-01", "45000.00"], ["2026-03-01", "50000.00"],
    ]);

    mockedUseReportsNetWorth.mockReturnValue({
      data: mockData,
      isLoading: false,
      error: null,
      refetch: mockRefetch,
      isFetching: false,
      dataUpdatedAt: Date.now(),
    } as unknown as ReturnType<typeof useReportsNetWorth>);

    render(<NetWorthWidget />, { wrapper: createWrapper() });

    // Should display net worth title
    expect(screen.getByText("Net Worth")).toBeInTheDocument();

    // Should display current net worth value
    expect(screen.getByText("$50,000")).toBeInTheDocument();

    // Should display percentage change (positive)
    // (50000 - 40000) / 40000 * 100 = 25%
    expect(screen.getByText("+25.0%")).toBeInTheDocument();
  });

  it("shows negative percentage for declining net worth", () => {
    const mockData = report("30000.00", [
      ["2026-01-01", "40000.00"], ["2026-02-01", "35000.00"], ["2026-03-01", "30000.00"],
    ]);

    mockedUseReportsNetWorth.mockReturnValue({
      data: mockData,
      isLoading: false,
      error: null,
      refetch: mockRefetch,
      isFetching: false,
      dataUpdatedAt: Date.now(),
    } as unknown as ReturnType<typeof useReportsNetWorth>);

    render(<NetWorthWidget />, { wrapper: createWrapper() });

    // Should display negative percentage
    // (30000 - 40000) / 40000 * 100 = -25%
    expect(screen.getByText("-25.0%")).toBeInTheDocument();
  });

  it("handles empty data gracefully", () => {
    const mockData = report("0.00", []);

    mockedUseReportsNetWorth.mockReturnValue({
      data: mockData,
      isLoading: false,
      error: null,
      refetch: mockRefetch,
      isFetching: false,
      dataUpdatedAt: Date.now(),
    } as unknown as ReturnType<typeof useReportsNetWorth>);

    render(<NetWorthWidget />, { wrapper: createWrapper() });

    // Should display zero
    expect(screen.getByText("$0")).toBeInTheDocument();
  });
  describe("incomplete total notice (FIN-14)", () => {
    const withData = (extra: Record<string, unknown>) => {
      mockedUseReportsNetWorth.mockReturnValue({
        data: { ...report("730.00", [["2026-11-17", "730.00"]]), ...extra },
        isLoading: false,
        error: null,
        refetch: mockRefetch,
        isFetching: false,
        dataUpdatedAt: Date.now(),
      } as unknown as ReturnType<typeof useReportsNetWorth>);
      render(<NetWorthWidget />, { wrapper: createWrapper() });
    };

    it("says which classes were left out when the total is incomplete", () => {
      withData({ incomplete: true, omittedValuations: ["holdings", "bonds"] });
      expect(screen.getByRole("status")).toHaveTextContent(
        "Some investment holdings and bonds have no current value, so this total leaves them out.",
      );
    });

    it.each([false, undefined])("discloses recorded omissions when incomplete is %s", incomplete => {
      withData({ historyCoverage: "current_only", incomplete, omittedValuations: ["bonds"] });
      expect(screen.getByText("$730")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Some bonds have no current value, so this total leaves them out.",
      );
    });

    it("shows no notice when the total is complete", () => {
      withData({ incomplete: false, omittedValuations: [] });
      expect(screen.queryByText(/leaves them out/)).not.toBeInTheDocument();
    });

    it("shows no notice when the response carries no flag (snapshot history)", () => {
      withData({});
      expect(screen.queryByText(/leaves them out/)).not.toBeInTheDocument();
    });
  });
  describe("today's value only (NEW-34, RC-14)", () => {
    const render730 = (historyCoverage: "current_only" | "snapshots") => {
      const date = historyCoverage === "current_only" ? "2027-01-01" : "2026-11-28";
      mockedUseReportsNetWorth.mockReturnValue({
        data: { ...report("730.00", [[date, "730.00"]]), historyCoverage },
        isLoading: false,
        error: null,
        refetch: mockRefetch,
        isFetching: false,
        dataUpdatedAt: Date.now(),
      } as unknown as ReturnType<typeof useReportsNetWorth>);
      render(<NetWorthWidget />, { wrapper: createWrapper() });
    };

    it("shows today's value outside the requested historical range without a change badge", () => {
      render730("current_only");
      expect(screen.getByText("$730")).toBeInTheDocument();
      expect(screen.getByText("No snapshot history is recorded yet: this is today's value.")).toBeInTheDocument();
      expect(screen.queryByText(/%$/)).not.toBeInTheDocument();
    });

    it("keeps the change badge for recorded snapshots", () => {
      render730("snapshots");
      expect(screen.queryByText(/No snapshot history/)).not.toBeInTheDocument();
      expect(screen.getByText("+0.0%")).toBeInTheDocument();
    });
  });
});
