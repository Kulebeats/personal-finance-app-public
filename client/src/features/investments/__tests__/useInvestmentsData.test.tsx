import { renderHook, act } from "@testing-library/react";
import { useInvestmentsData } from "../hooks/useInvestmentsData";
import { TestWrapper } from "@/test/test-utils";
import * as investmentHooks from "@/hooks/useInvestments";

// Mock the underlying hooks
vi.mock("@/hooks/useInvestments", () => ({
  useHoldings: vi.fn(),
  usePortfolioSummary: vi.fn(),
  useInvestmentPerformance: vi.fn(),
}));

// Mock use-format
vi.mock("@/hooks/use-format", () => ({
  useFormat: () => ({
    formatCurrency: (amount: number, currency: string) =>
      `${currency} ${amount.toFixed(2)}`,
  }),
}));

describe("useInvestmentsData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should return default state", () => {
    (investmentHooks.useHoldings as any).mockReturnValue({
      data: [],
      isLoading: false,
    });
    (investmentHooks.usePortfolioSummary as any).mockReturnValue({
      data: null,
      isLoading: false,
    });
    (investmentHooks.useInvestmentPerformance as any).mockReturnValue({
      data: [],
    });

    const { result } = renderHook(() => useInvestmentsData(), {
      wrapper: TestWrapper,
    });

    expect(result.current.displayCurrency).toBe("ZMW");
    expect(result.current.timeframe).toBe("1M");
    expect(result.current.holdings).toEqual([]);
    expect(result.current.allocationData).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it("should compute allocation data correctly", () => {
    const mockHoldings = [
      {
        id: "1",
        currentValue: { amount: "1000.00", currency: "ZMW" },
        security: { type: "stock", symbol: "A" },
      },
      {
        id: "2",
        currentValue: { amount: "500.00", currency: "ZMW" },
        security: { type: "bond", symbol: "B" },
      },
      {
        id: "3",
        currentValue: { amount: "500.00", currency: "ZMW" },
        security: { type: "stock", symbol: "C" },
      },
    ];

    (investmentHooks.useHoldings as any).mockReturnValue({
      data: mockHoldings,
      isLoading: false,
    });
    (investmentHooks.usePortfolioSummary as any).mockReturnValue({
      data: { totalValue: { amount: "2000.00", currency: "ZMW" } },
      isLoading: false,
    });
    (investmentHooks.useInvestmentPerformance as any).mockReturnValue({
      data: [],
    });

    const { result } = renderHook(() => useInvestmentsData(), {
      wrapper: TestWrapper,
    });

    const allocation = result.current.allocationData;
    if (allocation === null) throw new Error("Expected confirmed allocation data");
    expect(allocation).toHaveLength(2);
    // Stocks: 1500 total (75%)
    expect(allocation[0].name).toBe("Stocks");
    expect(allocation[0].value).toBe(75);
    // Bonds: 500 total (25%)
    expect(allocation[1].name).toBe("Bonds");
    expect(allocation[1].value).toBe(25);
  });
});
