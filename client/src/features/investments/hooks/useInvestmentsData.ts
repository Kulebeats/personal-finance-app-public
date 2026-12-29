import { useState, useMemo } from "react";
import {
  useHoldings,
  usePortfolioSummary,
  useInvestmentPerformance,
} from "@/hooks/useInvestments";
import { useFormat } from "@/hooks/use-format";
import { isCanonicalImportDate } from "@shared/import-date";
import type { PerformanceDataPoint } from "@shared/investment-performance";
import Decimal from "decimal.js";
import { isZero } from "@/lib/money";
import { isValuationMoney } from "../holding-valuation";

export type Currency = "ZMW" | "USD";
export type Timeframe = "1M" | "3M" | "YTD" | "1Y" | "ALL";
export type PerformanceState = "loading" | "unavailable" | "ready";

function isBalancePoint(point: unknown): point is Pick<PerformanceDataPoint, "date" | "value"> {
  if (!point || typeof point !== "object" || !("date" in point) || !("value" in point)) return false;
  const { date, value } = point;
  if (typeof date !== "string" || !isCanonicalImportDate(date)) return false;
  if (!value || typeof value !== "object" || !("amount" in value) || !("currency" in value)) return false;
  const { amount, currency } = value;
  return typeof amount === "string" && /^-?\d+(\.\d+)?$/.test(amount) && Number.isFinite(Number(amount)) &&
    typeof currency === "string" && currency.trim().length > 0;
}

function readPerformanceHistory(body: unknown): PerformanceDataPoint[] | null {
  if (!Array.isArray(body) || !body.every(isBalancePoint)) return null;
  const currency = body[0]?.value.currency;
  return body.every(point => point.value.currency === currency) ? body : null;
}

// Allocation colors by security type - Using CSS variables for dark mode support
const ALLOCATION_COLORS: Record<string, string> = {
  stock: "hsl(var(--chart-1))", // Blue
  bond: "hsl(var(--chart-2))", // Purple
  tbill: "hsl(var(--chart-4))", // Light Purple
  etf: "hsl(var(--chart-income))", // Green
  mutual_fund: "hsl(var(--chart-3))", // Cyan
  unit_trust: "hsl(var(--chart-5))", // Amber
  other: "hsl(var(--chart-neutral))", // Gray
};
const AllocationDecimal = Decimal.clone({ precision: 40 });

export function useInvestmentsData() {
  const [displayCurrency, setDisplayCurrency] = useState<Currency>("ZMW");
  const [timeframe, setTimeframe] = useState<Timeframe>("1M");

  const { formatCurrency } = useFormat();

  const {
    data: holdingsResult,
    isLoading: holdingsLoading,
  } = useHoldings({ baseCurrency: displayCurrency });
  const holdings = Array.isArray(holdingsResult) ? holdingsResult : [];

  const { data: portfolioSummary, isLoading: summaryLoading, isError: summaryError } =
    usePortfolioSummary(displayCurrency);

  const performanceQuery = useInvestmentPerformance(timeframe);
  const history = useMemo(() => readPerformanceHistory(performanceQuery.data), [performanceQuery.data]);
  const performanceState: PerformanceState = performanceQuery.isError ? "unavailable"
    : performanceQuery.isLoading ? "loading" : history === null ? "unavailable" : "ready";

  const isLoading = holdingsLoading || summaryLoading;
  const totalValue = isValuationMoney(portfolioSummary?.totalValue) ? portfolioSummary.totalValue : null;
  const summaryCurrency = totalValue?.currency ?? displayCurrency;
  const holdingsCurrency = holdings[0]?.currentValue?.currency ?? summaryCurrency;
  const summaryState: "loading" | "unavailable" | "ready" = summaryLoading ? "loading"
    : summaryError || !totalValue ? "unavailable" : "ready";
  const basis = portfolioSummary?.totalCostBasis;
  const gain = portfolioSummary?.totalGainLoss;
  const hasBasis = isValuationMoney(basis) && basis.currency === totalValue?.currency;
  const totalGainLoss = hasBasis && isValuationMoney(gain) && gain.currency === basis.currency ? gain : null;
  const returnPercent = portfolioSummary?.totalGainLossPercent;
  const totalGainLossPercent = totalGainLoss && hasBasis && !isZero(basis) &&
    typeof returnPercent === "number" && Number.isFinite(returnPercent) ? returnPercent : null;

  // Compute allocation from real holdings
  const allocationData = useMemo(() => {
    if (!Array.isArray(holdingsResult)) return null;
    const currency = holdingsResult[0]?.currentValue?.currency;
    const byType = new Map<string, Decimal>();
    for (const holding of holdingsResult) {
      const value = holding.currentValue;
      if (!isValuationMoney(value) || value.currency !== currency ||
          (holding.baseCurrency !== undefined && holding.baseCurrency !== value.currency)) return null;
      const type = holding.security?.type || "other";
      byType.set(type, (byType.get(type) ?? new AllocationDecimal(0)).plus(value.amount));
    }
    if (!currency) return [];
    const groups = [...byType.entries()];
    const total = groups.reduce((sum, [, value]) => sum.plus(value), new AllocationDecimal(0));

    // Convert to allocation data format
    const typeLabels: Record<string, string> = {
      stock: "Stocks",
      bond: "Bonds",
      tbill: "T-Bills",
      etf: "ETFs",
      mutual_fund: "Mutual Funds",
      unit_trust: "Unit Trusts",
      other: "Other",
    };

    return groups.sort(([, a], [, b]) => b.comparedTo(a))
      .map(([type, value]) => ({
        name: typeLabels[type] || type,
        value: total.greaterThan(0)
          ? value.div(total).times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_CEIL).toNumber()
          : 0,
        amount: { amount: value.toFixed(), currency },
        color: ALLOCATION_COLORS[type] || ALLOCATION_COLORS.other,
      }));
  }, [holdingsResult]);

  return {
    // State
    displayCurrency,
    setDisplayCurrency,
    timeframe,
    setTimeframe,
    isLoading,
    holdingsLoading,
    holdingsCurrency,
    summaryCurrency,
    summaryState,

    // Data
    holdings,
    portfolioSummary,
    performanceHistory: performanceState === "ready" ? history ?? [] : [],
    performanceState,
    performanceFetching: performanceQuery.isFetching,
    allocationData,
    totalValue,
    totalGainLoss,
    totalGainLossPercent,

    // Actions
    formatCurrency,
    retryPerformance: () => { void performanceQuery.refetch(); },
  };
}
