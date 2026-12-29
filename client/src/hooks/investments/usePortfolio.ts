/**
 * Portfolio Hooks
 *
 * TanStack Query hooks for portfolio summary, analytics, and performance.
 *
 * @module hooks/investments/usePortfolio
 */

import { useQuery } from "@tanstack/react-query";
import type { PerformanceDataPoint } from "@shared/investment-performance";
import type { MoneyDto } from "@shared/money";
import { apiRequest } from "../../lib/queryClient";
import { investmentKeys } from "./keys";
import type { PortfolioSummary, AttributionResult } from "./types";
import { valuationQueryPolicy } from "./valuationQueryPolicy";

interface PortfolioSummaryEnvelope {
  success: true;
  data: PortfolioSummary;
  meta?: { baseCurrency?: string };
}

function isSummaryMoney(value: unknown, currency?: string): value is MoneyDto {
  if (!value || typeof value !== "object" || !("amount" in value) || !("currency" in value)) return false;
  return typeof value.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(value.amount) &&
    typeof value.currency === "string" && value.currency.trim().length > 0 &&
    (currency === undefined || value.currency === currency);
}

function readPortfolioSummary(body: unknown): PortfolioSummaryEnvelope {
  const envelope = body as PortfolioSummaryEnvelope | null;
  if (envelope?.success !== true || !envelope.data || typeof envelope.data !== "object" ||
      Array.isArray(envelope.data) || !isSummaryMoney(envelope.data.totalValue)) {
    throw new Error("Portfolio summary unavailable");
  }

  const { data, meta } = envelope;
  const currency = data.totalValue.currency;
  if ((meta !== undefined && (!meta || typeof meta !== "object" || Array.isArray(meta))) ||
      (meta?.baseCurrency !== undefined && meta.baseCurrency !== currency) ||
      (data.baseCurrency !== undefined && data.baseCurrency !== currency) ||
      (data.totalCostBasis != null && !isSummaryMoney(data.totalCostBasis, currency)) ||
      (data.totalGainLoss != null && !isSummaryMoney(data.totalGainLoss, currency)) ||
      (data.totalGainLossPercent != null && !Number.isFinite(data.totalGainLossPercent))) {
    throw new Error("Portfolio summary unavailable");
  }
  return envelope;
}

export function usePortfolioSummary(baseCurrency?: string) {
  return useQuery({
    ...valuationQueryPolicy,
    queryKey: investmentKeys.portfolioSummary(baseCurrency),
    queryFn: async () => {
      const params = new URLSearchParams();
      if (baseCurrency) params.append("baseCurrency", baseCurrency);
      const query = params.toString();
      const url = query
        ? `/api/investments/portfolio/summary?${query}`
        : "/api/investments/portfolio/summary";
      const response = await apiRequest("GET", url);
      return readPortfolioSummary(await response.json());
    },
    select: ({ data }) => ({ ...data, baseCurrency: data.totalValue.currency }),
  });
}

export function useFXAttribution() {
  return useQuery({
    queryKey: investmentKeys.fxAttribution(),
    queryFn: async () => {
      const response = await apiRequest(
        "GET",
        "/api/investments/analytics/fx-attribution"
      );
      return response.json() as Promise<AttributionResult[]>;
    },
    staleTime: 5 * 60 * 1000,
  });
}

export function useInvestmentPerformance(timeframe: string = "1M") {
  return useQuery({
    queryKey: investmentKeys.performance(timeframe),
    queryFn: async () => {
      const response = await apiRequest(
        "GET",
        `/api/investments/analytics/performance?timeframe=${timeframe}`
      );
      return response.json() as Promise<PerformanceDataPoint[]>;
    },
    staleTime: 5 * 60 * 1000,
  });
}

/** The household's current calendar year (NEW-22): the tax report's default
 * and latest year, so it never follows the browser's clock or zone. */
export function useTaxYear() {
  return useQuery({
    queryKey: investmentKeys.taxYear(),
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/investments/tax/year");
      const body = await response.json() as { year?: unknown };
      if (typeof body.year !== "number" || !Number.isInteger(body.year)) throw new Error("Tax year unavailable");
      return body.year;
    },
  });
}

export function useTaxSummary(year: number | undefined) {
  return useQuery({
    queryKey: investmentKeys.taxSummary(year ?? 0),
    enabled: year !== undefined,
    queryFn: async () => {
      const response = await apiRequest(
        "GET",
        `/api/investments/tax/summary?year=${year}`
      );
      // Server returns decimal strings (MoneyDto convention) for exact
      // regulatory precision - never JS numbers. See InvestmentTaxService.
      return response.json() as Promise<{
        year: number;
        realizedGains: string;
        interestIncome: string;
        dividendIncome: string;
        grossIncome: string;
        totalWht: string;
        netIncome: string;
        currency: string;
      }>;
    },
  });
}
