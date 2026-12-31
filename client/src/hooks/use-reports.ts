import { throwIfResNotOk } from "@/lib/queryClient";
import { protectedFetch } from "@/lib/protected-fetch";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
/**
 * React Query hooks for Analytics & Reporting API
 *
 * These hooks connect to the backend analytics endpoints defined in
 * docs/Analytics & Reporting Architecture.md
 *
 * Key improvements over basic implementation:
 * - useInfiniteQuery for paginated transaction drilldowns
 * - Centralized query key factories for cache management
 * - Configurable stale times per report type
 * - Utility hooks for common date ranges
 * - Prefetch utilities for faster dashboard loading
 */

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  focusManager,
  onlineManager,
  useQuery,
  useInfiniteQuery,
  useQueryClient,
  type UseQueryOptions,
  type UseQueryResult,
  type FetchNextPageOptions,
  type InfiniteData,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { apiCall } from "@/lib/api";
import { calendarMonthRange, getCalendarTimeZone, useCalendarDay, useCalendarYearMonth, useHouseholdCalendarDay } from "@/lib/calendarZone";
import { householdMonthRange } from "@shared/household-calendar";
import { useSettings } from "@/contexts/SettingsContext";
import type {
  ReportsAnnualResponse,
  ReportsBreakdownGroupBy,
  ReportsCashflowResponse,
  ReportsCompareMode,
  ReportsIncomeResponse,
  ReportsInterval,
  ReportsNetWorthResponse,
  ReportsExportItem,
  ReportsExportsResponse,
  ReportsSankeyMode,
  ReportsSankeyResponse,
  ReportsSavingsRateResponse,
  ReportsScope,
  ReportsSort,
  ReportsSpendingBreakdownResponse,
  ReportsSpendingTrendResponse,
  ReportsTransactionsResponse,
  ReportsTxnType,
  // NEW: Annual Dashboard types
  ReportsFinancialRatiosResponse,
  ReportsDebtResponse,
  ReportsNetWorthChangesResponse,
  ReportsExpenseClassificationResponse,
  ReportsGoalsProgressResponse,
  ReportsSubcategoryBreakdownResponse,
  ReportsForecastResponse,
  ReportsCustomResponse,
  ReportsCustomParams,
} from "@shared/reports";

// ============================================================================
// CONFIGURATION
// ============================================================================

/**
 * Stale time configurations for different report types (in milliseconds)
 * Controls how long data is considered fresh before refetching
 */
export const REPORT_STALE_TIMES = {
  /** Annual reports - data rarely changes */
  annual: 300_000, // 5 minutes

  /** Net worth - snapshot-based, less volatile */
  netWorth: 300_000, // 5 minutes

  /** Sankey - revalidate current visibility */
  sankey: 0,

  /** Cashflow - moderate freshness */
  cashflow: 180_000, // 3 minutes

  /** Budget comparison - moderate freshness */
  budgetComparison: 180_000, // 3 minutes

  /** Spending breakdown - moderate freshness */
  spendingBreakdown: 180_000, // 3 minutes

  /** Spending trend - comparison data */
  spendingTrend: 120_000, // 2 minutes

  /** Income report */
  income: 180_000, // 3 minutes

  /** Savings rate */
  savingsRate: 180_000, // 3 minutes

  /** Transaction drilldown - revalidate current visibility */
  transactions: 0,

  /** Export history - changes only when exporting */
  exports: 60_000, // 1 minute
} as const;

// ============================================================================
// API UTILITIES
// ============================================================================

type ApiSuccess<T> = { success: true; data: T; message?: string };
type ApiFailure = {
  success: false;
  error?: { code?: string; message?: string; details?: unknown };
};

/**
 * Fetch JSON from API with proper error handling
 */
async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await protectedFetch(url, signal
    ? { credentials: "include", signal }
    : { credentials: "include" });
  await throwIfResNotOk(res);
  const json = (await res.json()) as ApiSuccess<T> | ApiFailure;

  if (!json.success) {
    const error = new Error(
      json.error?.message || "Request failed"
    ) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = json.error?.code;
    error.details = json.error?.details;
    throw error;
  }



  return json.data;
}

/**
 * Build URL search params, filtering out undefined/null values
 */
function toQueryString(params: Record<string, unknown>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    qs.set(key, String(value));
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}

function useReportParams<T extends { timezone?: string }>(params: T): T {
  const { timezone } = useSettings();
  return { ...params, timezone: params.timezone ?? timezone };
}

const visibilityReportOptions = {
  refetchOnMount: "always",
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

const reportRefreshSubscriptions = new WeakMap<Query, { observers: number; unsubscribe: () => void }>();

function subscribeReportRefresh(client: QueryClient, query: Query) {
  const subscribed = reportRefreshSubscriptions.get(query);
  if (subscribed) {
    subscribed.observers += 1;
  } else {
    const refresh = (active: boolean) => {
      if (!active || !query.isActive()) return;
      const filters = { queryKey: query.queryKey, exact: true, type: "active" } as const;
      // A refetch can otherwise join a fetch that started before focus or reconnect.
      void client.cancelQueries(filters);
      void client.refetchQueries(filters);
    };
    const unsubscribeFocus = focusManager.subscribe(refresh);
    const unsubscribeOnline = onlineManager.subscribe(refresh);
    reportRefreshSubscriptions.set(query, {
      observers: 1,
      unsubscribe: () => {
        unsubscribeFocus();
        unsubscribeOnline();
      },
    });
  }

  return () => {
    const subscription = reportRefreshSubscriptions.get(query);
    if (!subscription) return;
    subscription.observers -= 1;
    if (subscription.observers === 0) {
      subscription.unsubscribe();
      reportRefreshSubscriptions.delete(query);
    }
  };
}

function useCurrentReportFields<TData>(
  queryKey: QueryKey,
  result: UseQueryResult<TData>,
  retainConfirmedDuringRefresh = false,
) {
  const client = useQueryClient();
  const query = client.getQueryCache().find({ queryKey, exact: true });
  const enabled = result.isEnabled;
  useEffect(() => {
    if (!query) return;
    if (!enabled) {
      if (!query.isActive()) {
        void client.cancelQueries({ queryKey: query.queryKey, exact: true });
      }
      return;
    }
    return subscribeReportRefresh(client, query);
  }, [client, query, enabled]);

  const refreshing = enabled && result.fetchStatus !== "idle";
  const confirmed = enabled && result.isSuccess && !result.isPlaceholderData
    && !query?.state.isInvalidated;
  const retainConfirmed = retainConfirmedDuringRefresh && confirmed && result.isFetchedAfterMount;
  const current = confirmed && (!refreshing || retainConfirmed);
  return {
    client,
    query,
    fields: {
      data: current ? result.data : undefined,
      dataUpdatedAt: current ? result.dataUpdatedAt : 0,
      error: enabled && !refreshing ? result.error : null,
      isLoading: (refreshing && !retainConfirmed) || result.isLoading,
    },
  };
}

const reportInvalidations = new WeakSet<Query>();

function useConfirmedReportRead<TData>(
  queryKey: QueryKey,
  result: UseQueryResult<TData>,
  retainConfirmedDuringRefresh = false,
) {
  const { client, query, fields } = useCurrentReportFields(queryKey, result, retainConfirmedDuringRefresh);
  const subscribeInvalidation = useCallback((notify: () => void) => client.getQueryCache().subscribe(event => {
    if (!query || event.type !== "updated" || event.query !== query) return;
    if (event.action.type === "invalidate" && query.state.fetchStatus !== "idle" && !reportInvalidations.has(query)) {
      // Invalidation notifies before TanStack refetches. Cancel first so a cold read cannot be joined.
      reportInvalidations.add(query);
      try {
        void query.cancel({ revert: true });
        // Cancellation restores the pre-fetch state, including its invalidation flag.
        query.invalidate();
      } finally {
        reportInvalidations.delete(query);
      }
    }
    notify();
  }), [client, query]);
  const getInvalidation = () => !!query && (query.state.isInvalidated || reportInvalidations.has(query));
  const invalidated = useSyncExternalStore(subscribeInvalidation, getInvalidation, getInvalidation);
  return {
    ...result,
    ...fields,
    data: invalidated ? undefined : fields.data,
    dataUpdatedAt: invalidated ? 0 : fields.dataUpdatedAt,
  };
}

// ============================================================================
// QUERY KEY FACTORIES
// ============================================================================

/**
 * Centralized query key generation for cache management
 * Use these for cache invalidation and prefetching
 *
 * @example
 * // Invalidate all reports
 * queryClient.invalidateQueries({ queryKey: reportKeys.all });
 *
 * // Invalidate specific report
 * queryClient.invalidateQueries({ queryKey: reportKeys.cashflow(params) });
 */
export const reportKeys = {
  all: ["reports"] as const,

  annual: (params: ReportsAnnualParams) =>
    ["reports", "annual", params] as const,

  cashflow: (params: ReportsCashflowParams) =>
    ["reports", "cashflow", params] as const,

  budgetComparison: (params: ReportsBudgetComparisonParams) =>
    ["reports", "cashflow", "budget", params] as const,

  sankey: (params: ReportsSankeyParams) =>
    ["reports", "sankey", params] as const,

  spendingBreakdown: (params: ReportsSpendingBreakdownParams) =>
    ["reports", "spending", "breakdown", params] as const,

  spendingTrend: (params: ReportsSpendingTrendParams) =>
    ["reports", "spending", "trend", params] as const,

  income: (params: ReportsIncomeParams) =>
    ["reports", "income", params] as const,

  netWorth: (params: ReportsNetWorthParams) =>
    ["reports", "netWorth", params] as const,

  savingsRate: (params: ReportsSavingsRateParams) =>
    ["reports", "savingsRate", params] as const,

  transactions: (params: ReportsTransactionsParams) =>
    ["reports", "transactions", params] as const,

  transactionsInfinite: (params: Omit<ReportsTransactionsParams, "cursor">) =>
    ["reports", "transactions", "infinite", params] as const,

  exports: (params: ReportsExportsParams) =>
    ["reports", "exports", params] as const,

  export: (id: string) => ["reports", "export", id] as const,

  // NEW: Annual Dashboard query keys
  financialRatios: (params: ReportsFinancialRatiosParams) =>
    ["reports", "financial-ratios", params] as const,

  debt: (params: Record<string, any>) => ["reports", "debt", params] as const,
  custom: ({ showComparison, ...params }: Record<string, any>) =>
    ["reports", "custom", showComparison === true ? { ...params, showComparison } : params] as const,

  netWorthChanges: (params: ReportsNetWorthChangesParams) =>
    ["reports", "net-worth-changes", params] as const,

  expenseClassification: (params: ReportsExpenseClassificationParams) =>
    ["reports", "expense-classification", params] as const,

  goalsProgress: (params: ReportsGoalsProgressParams) =>
    ["reports", "goals-progress", params] as const,

  subcategoryBreakdown: (params: ReportsSubcategoryBreakdownParams) =>
    ["reports", "subcategory-breakdown", params] as const,

  /** `firstMonth` is the household month the forecast starts in; the server reads it from its own calendar. */
  forecast: (params: ReportsForecastParams, firstMonth: string) =>
    ["reports", "forecast", params, firstMonth] as const,
};

// ============================================================================
// TYPES
// ============================================================================

type ApiResponse<T> = {
  success: boolean;
  data: T;
  error?: {
    code: string;
    message: string;
  };
};

// ============================================================================
// PARAM TYPES
// ============================================================================

export type ReportsAnnualParams = {
  year: number;
  compareYear?: number;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsCashflowParams = {
  from: string;
  to: string;
  interval?: ReportsInterval;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  merchantId?: string;
  timezone?: string;
  // Forecast parameters
  includeForecast?: boolean;
  forecastMonths?: number;
};

export type ReportsBudgetComparisonParams = {
  from: string;
  to: string;
  interval?: ReportsInterval;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsSankeyParams = {
  from: string;
  to: string;
  mode: ReportsSankeyMode;
  maxNodes?: number;
  includeSavingsNode?: boolean;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsSpendingBreakdownParams = {
  from: string;
  to: string;
  groupBy?: ReportsBreakdownGroupBy;
  limit?: number;
  includeOther?: boolean;
  type?: ReportsTxnType;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  merchantId?: string;
  categoryGroupId?: string;
  timezone?: string;
};

export type ReportsSpendingTrendParams = {
  from: string;
  to: string;
  interval?: ReportsInterval;
  compare?: ReportsCompareMode;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  merchantId?: string;
  timezone?: string;
};

export type ReportsIncomeParams = {
  from: string;
  to: string;
  interval?: ReportsInterval;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsNetWorthParams = {
  from: string;
  to: string;
  interval?: "day" | "month";
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsSavingsRateParams = {
  from: string;
  to: string;
  interval?: "week" | "month";
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsTransactionsParams = {
  from: string;
  to: string;
  categoryId?: string;
  categoryGroupId?: string;
  merchantId?: string;
  accountId?: string;
  tagId?: string;
  type?: ReportsTxnType;
  search?: string;
  sort?: ReportsSort;
  limit?: number;
  cursor?: string;
  scope?: ReportsScope;
  includePending?: boolean;
  includeTransfers?: boolean;
  timezone?: string;
};

export type ReportsExportsParams = {
  status?: string;
  limit?: number;
};

// NEW: Annual Dashboard param types
export type ReportsFinancialRatiosParams = {
  from: string;
  to: string;
  scope?: ReportsScope;
  timezone?: string;
};

export type ReportsDebtParams = {
  from: string;
  to: string;
  scope?: ReportsScope;
  timezone?: string;
};

export type ReportsNetWorthChangesParams = {
  from: string;
  to: string;
  scope?: ReportsScope;
  timezone?: string;
};

export type ReportsExpenseClassificationParams = {
  from: string;
  to: string;
  scope?: ReportsScope;
  timezone?: string;
};

export type ReportsGoalsProgressParams = {
  year?: number;
  scope?: ReportsScope;
  timezone?: string;
};

export type ReportsSubcategoryBreakdownParams = {
  from: string;
  to: string;
  type?: "income" | "expense" | "savingsContributions" | "debt";
  categoryId?: string;
  groupId?: string;
  scope?: ReportsScope;
  timezone?: string;
};

export type ReportsForecastParams = {
  metric: string;
  projectionMonths: number;
  baselineMonths?: number;
  confidenceLevel?: number;
  scope?: ReportsScope;
  timezone?: string;
};

// ============================================================================
// HOOKS
// ============================================================================

/**
 * Annual Dashboard Report
 *
 * Returns yearly totals, monthly breakdown, cumulative series, and category breakdown
 *
 * @example
 * const { data, isLoading } = useReportsAnnual({ year: 2024 });
 * // data.monthly for bar charts
 * // data.cumulativeSeries for line charts
 * // data.breakdown.expenses for pie charts
 */
export function useReportsAnnual(
  params: ReportsAnnualParams,
  options?: Omit<UseQueryOptions<ReportsAnnualResponse>, "queryKey" | "queryFn">,
  readPolicy?: { retainConfirmedDuringRefresh?: boolean },
) {
  const queryParams = useReportParams(params);
  const queryKey = reportKeys.annual(queryParams);
  const result = useQuery<ReportsAnnualResponse>({
    ...options,
    ...visibilityReportOptions,
    queryKey,
    queryFn: async ({ signal }) => {
      // Check for mock data toggle
      const { USE_MOCK_DATA, getMockAnnualData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockAnnualData(params.year) as ReportsAnnualResponse;
      }
      return fetchJson<ReportsAnnualResponse>(
        `/api/reports/annual${toQueryString(queryParams)}`, signal,
      );
    },
    staleTime: 0,
  });
  return useConfirmedReportRead(queryKey, result, readPolicy?.retainConfirmedDuringRefresh);
}

/**
 * Cash Flow Report
 *
 * Returns income vs expenses over time periods
 *
 * @example
 * const { data } = useReportsCashflow({
 *   from: "2024-01-01",
 *   to: "2024-12-31",
 *   interval: "month"
 * });
 */
export function useReportsCashflow(
  params: ReportsCashflowParams,
  options?: Omit<
    UseQueryOptions<ReportsCashflowResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.cashflow(queryParams),
    queryFn: () =>
      fetchJson<ReportsCashflowResponse>(
        `/api/reports/cashflow${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.cashflow,
    ...options,
  });
}

/**
 * Budget vs Actual Comparison Report
 *
 * Returns comparison of actual spending against budgets
 *
 * @example
 * const { data } = useReportsBudgetComparison({
 *   from: "2024-01-01",
 *   to: "2024-01-31",
 *   interval: "month"
 * });
 */
export function useReportsBudgetComparison(
  params: ReportsBudgetComparisonParams,
  options?: Omit<
    UseQueryOptions<BudgetComparisonResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.budgetComparison(queryParams),
    queryFn: () =>
      fetchJson<BudgetComparisonResponse>(
        `/api/reports/cashflow/budget${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.budgetComparison,
    ...options,
  });
}

// Budget comparison response type (matches server response)
export interface BudgetComparisonResponse {
  comparison: Array<{
    period: string;
    categoryId: string;
    categoryName: string;
    actual: { amount: string; currency: string };
    budgeted: { amount: string; currency: string };
    variance: { amount: string; currency: string };
    variancePercent: number;
    status: "under" | "on_track" | "over" | "unbudgeted";
  }>;
  summary: {
    totalActual: { amount: string; currency: string };
    totalBudgeted: { amount: string; currency: string };
    totalVariance: { amount: string; currency: string };
    categoriesOverBudget: number;
    categoriesUnderBudget: number;
  };
  metadata: {
    budgetsCovered: number;
    categoriesWithoutBudget: string[];
    periodNormalization: "prorated" | "full";
  };
}

/**
 * Sankey Diagram Report
 *
 * Returns nodes and links for Nivo Sankey visualization
 *
 * @example
 * const { data } = useReportsSankey({
 *   from: "2024-01-01",
 *   to: "2024-12-31",
 *   mode: "income_to_expense_groups"
 * });
 * // Pass data.sankey directly to ResponsiveSankey
 */
export function useReportsSankey(
  params: ReportsSankeyParams,
  options?: Omit<UseQueryOptions<ReportsSankeyResponse>, "queryKey" | "queryFn">
) {
  const queryParams = useReportParams(params);
  const queryKey = reportKeys.sankey(queryParams);
  const result = useQuery<ReportsSankeyResponse>({
    ...options,
    ...visibilityReportOptions,
    queryKey,
    queryFn: ({ signal }) =>
      fetchJson<ReportsSankeyResponse>(
        `/api/reports/sankey${toQueryString(queryParams)}`, signal,
      ),
    staleTime: REPORT_STALE_TIMES.sankey,
  });
  const { fields } = useCurrentReportFields(queryKey, result);
  return { ...result, ...fields };
}

/**
 * Spending Breakdown Report
 *
 * Returns spending grouped by category, merchant, or tag
 *
 * @example
 * const { data } = useReportsSpendingBreakdown({
 *   from: "2024-01-01",
 *   to: "2024-01-31",
 *   groupBy: "categoryGroup",
 *   limit: 10
 * });
 */
export function useReportsSpendingBreakdown(
  params: ReportsSpendingBreakdownParams,
  options?: Omit<
    UseQueryOptions<ReportsSpendingBreakdownResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.spendingBreakdown(queryParams),
    queryFn: () =>
      fetchJson<ReportsSpendingBreakdownResponse>(
        `/api/reports/spending/breakdown${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.spendingBreakdown,
    ...options,
  });
}

/**
 * Spending Trend Report
 *
 * Returns spending over time with optional comparison to previous period
 *
 * @example
 * const { data } = useReportsSpendingTrend({
 *   from: "2024-12-01",
 *   to: "2024-12-31",
 *   compare: "previous_period"
 * });
 */
export function useReportsSpendingTrend(
  params: ReportsSpendingTrendParams,
  options?: Omit<
    UseQueryOptions<ReportsSpendingTrendResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.spendingTrend(queryParams),
    queryFn: () =>
      fetchJson<ReportsSpendingTrendResponse>(
        `/api/reports/spending/trend${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.spendingTrend,
    ...options,
  });
}

/**
 * Income Report
 *
 * Returns income vs expenses by period
 */
export function useReportsIncome(
  params: ReportsIncomeParams,
  options?: Omit<UseQueryOptions<ReportsIncomeResponse>, "queryKey" | "queryFn">
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.income(queryParams),
    queryFn: () =>
      fetchJson<ReportsIncomeResponse>(
        `/api/reports/income${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.income,
    ...options,
  });
}

/**
 * Net Worth Report
 *
 * Returns net worth history from daily/monthly snapshots
 *
 * @example
 * const { data } = useReportsNetWorth({
 *   from: "2024-01-01",
 *   to: "2024-12-31",
 *   interval: "month"
 * });
 * // data.series is Nivo Line-ready
 */
export function useReportsNetWorth(
  params: ReportsNetWorthParams,
  options?: Omit<
    UseQueryOptions<ReportsNetWorthResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.netWorth(queryParams),
    queryFn: () =>
      fetchJson<ReportsNetWorthResponse>(
        `/api/reports/net-worth${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.netWorth,
    ...options,
  });
}

/**
 * Savings Rate Report
 *
 * Returns savings rate (savings/income) over time
 */
export function useReportsSavingsRate(
  params: ReportsSavingsRateParams,
  options?: Omit<
    UseQueryOptions<ReportsSavingsRateResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.savingsRate(queryParams),
    queryFn: () =>
      fetchJson<ReportsSavingsRateResponse>(
        `/api/reports/savings-rate${toQueryString(queryParams)}`
      ),
    staleTime: REPORT_STALE_TIMES.savingsRate,
    ...options,
  });
}

/**
 * Transactions Drilldown (Simple Query)
 *
 * Use for single-page transaction lists
 * For infinite scrolling, use useReportsTransactionsInfinite instead
 *
 * Requires at least one filter: categoryId, merchantId, accountId, tagId, type, or search
 */
export function useReportsTransactions(params: ReportsTransactionsParams) {
  const enabled =
    Boolean(params.type) ||
    Boolean(params.search) ||
    Boolean(params.categoryId) ||
    Boolean(params.categoryGroupId) ||
    Boolean(params.merchantId) ||
    Boolean(params.accountId) ||
    Boolean(params.tagId);

  const queryParams = useReportParams(params);
  const queryKey = reportKeys.transactions(queryParams);
  const result = useQuery({
    ...visibilityReportOptions,
    queryKey,
    queryFn: ({ signal }) =>
      fetchJson<ReportsTransactionsResponse>(
        `/api/reports/transactions${toQueryString(queryParams)}`, signal,
      ),
    enabled,
    staleTime: REPORT_STALE_TIMES.transactions,
  });
  const { fields } = useCurrentReportFields(queryKey, result);
  return { ...result, ...fields };
}

interface ReportsTransactionsInfiniteResult {
  data: InfiniteData<ReportsTransactionsResponse> | undefined;
  dataUpdatedAt: number;
  error: Error | null;
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  fetchNextPage: (options?: FetchNextPageOptions) => Promise<{ data: InfiniteData<ReportsTransactionsResponse> } | undefined>;
  refetch: () => Promise<void>;
}

/**
 * Transactions Drilldown (Infinite Query)
 *
 * Returns paginated transactions with cursor-based pagination.
 * A next-page call resolves to undefined if the current cursor is unavailable
 * or the page read is superseded. Refreshes publish through this hook's state.
 *
 * @example
 * const {
 *   data,
 *   fetchNextPage,
 *   hasNextPage,
 *   isFetchingNextPage
 * } = useReportsTransactionsInfinite({
 *   from: "2024-01-01",
 *   to: "2024-12-31",
 *   categoryId: "uuid-here",
 *   limit: 20
 * });
 *
 * // Flatten pages for display
 * const allTransactions = data?.pages.flatMap(page => page.items) ?? [];
 */
export function useReportsTransactionsInfinite(
  params: Omit<ReportsTransactionsParams, "cursor">
): ReportsTransactionsInfiniteResult {
  const enabled =
    Boolean(params.type) ||
    Boolean(params.search) ||
    Boolean(params.categoryId) ||
    Boolean(params.categoryGroupId) ||
    Boolean(params.merchantId) ||
    Boolean(params.accountId) ||
    Boolean(params.tagId);

  const baseParams = useReportParams(params);
  const queryKey = reportKeys.transactionsInfinite(baseParams);
  const result = useInfiniteQuery({
    ...visibilityReportOptions,
    queryKey,
    queryFn: ({ pageParam, signal }) => {
      const queryParams: ReportsTransactionsParams = {
        ...baseParams,
        cursor: pageParam as string | undefined,
      };
      return fetchJson<ReportsTransactionsResponse>(
        `/api/reports/transactions${toQueryString(queryParams)}`, signal,
      );
    },
    enabled,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.page.nextCursor ?? undefined,
    staleTime: REPORT_STALE_TIMES.transactions,
  });
  const { client, query, fields } = useCurrentReportFields(queryKey, result);
  const activeRead = useRef<{ query: Query; operation: OperationLifetime | null } | null>(null);
  useEffect(() => {
    if (!query || !enabled) return;
    activeRead.current = { query, operation: captureOperationLifetime() };
    return () => { activeRead.current = null; };
  }, [query, enabled]);

  const getActiveRead = () => {
    const origin = activeRead.current;
    if (origin && origin.query === query && captureOperationLifetime() === origin.operation
      && origin.operation?.active !== false
      && client.getQueryCache().find({ queryKey, exact: true }) === query) {
      return origin;
    }
  };

  const fetchNextPage = async (options?: FetchNextPageOptions) => {
    const origin = getActiveRead();
    if (!origin) return;
    const canPage = () => {
      const { status, fetchStatus, isInvalidated } = origin.query.state;
      return getActiveRead() === origin && status === "success" && fetchStatus === "idle" && !isInvalidated;
    };
    // Even a callback saved before revalidation must use the currently accepted cursor.
    if (!canPage()) return;
    const accepted = client.getQueryData<InfiniteData<ReportsTransactionsResponse>>(queryKey);
    if (!accepted?.pages.at(-1)?.page.nextCursor) return;

    const next = await result.fetchNextPage({ ...options, cancelRefetch: false });
    if (canPage() && next.data && origin.query.state.data === next.data) return { data: next.data };
  };

  const refetch = async () => {
    const origin = getActiveRead();
    if (origin?.query.state.fetchStatus === "idle") {
      await result.refetch({ cancelRefetch: false });
    }
  };

  return {
    data: fields.data,
    dataUpdatedAt: fields.dataUpdatedAt,
    error: fields.error,
    isLoading: fields.isLoading,
    isFetchingNextPage: result.isFetchingNextPage,
    hasNextPage: Boolean(fields.data) && result.hasNextPage,
    fetchNextPage,
    refetch,
  };
}

/**
 * Export history list
 */
export function useReportsExports(
  params: ReportsExportsParams = {},
  options?: Omit<
    UseQueryOptions<ReportsExportsResponse>,
    "queryKey" | "queryFn"
  >
) {
  return useQuery({
    queryKey: reportKeys.exports(params),
    queryFn: () =>
      fetchJson<ReportsExportsResponse>(
        `/api/reports/exports${toQueryString(params)}`
      ),
    staleTime: REPORT_STALE_TIMES.exports,
    ...options,
  });
}

/**
 * Export metadata by id
 */
export function useReportsExport(
  id: string | null | undefined,
  options?: Omit<UseQueryOptions<ReportsExportItem>, "queryKey" | "queryFn">
) {
  const enabled = Boolean(id);
  return useQuery({
    queryKey: reportKeys.export(id || "unknown"),
    queryFn: () => fetchJson<ReportsExportItem>(`/api/reports/exports/${id}`),
    enabled,
    staleTime: REPORT_STALE_TIMES.exports,
    ...options,
  });
}

export function getReportsExportDownloadUrl(id: string): string {
  return `/api/reports/exports/${id}?download=true`;
}

/**
 * Create a CSV/report export and return its id. Shared by the Reports page,
 * CashFlow page, and merchant detail so the mutation goes through apiCall
 * (x-csrf-token attached; raw fetch 403s in a real browser session).
 */
export async function requestReportExport(
  payload: Record<string, unknown>,
): Promise<string> {
  const result = await apiCall<{ success: boolean; data?: { id?: string } }>(
    "/reports/exports",
    { method: "POST", body: JSON.stringify(payload) },
  );
  const id = result.data?.id;
  if (!result.success || !id) {
    throw new Error("Export failed");
  }
  return id;
}

// ============================================================================
// NEW: Annual Dashboard Hooks
// ============================================================================

/**
 * Financial Ratios (DTI, Emergency Fund, Liquidity, Burn Rate)
 */
export function useReportsFinancialRatios(
  params: ReportsFinancialRatiosParams,
  options?: Omit<
    UseQueryOptions<ReportsFinancialRatiosResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.financialRatios(queryParams),
    queryFn: async () => {
      const { USE_MOCK_DATA, getMockFinancialRatiosData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockFinancialRatiosData() as ReportsFinancialRatiosResponse;
      }
      return fetchJson<ReportsFinancialRatiosResponse>(
        `/api/reports/ratios${toQueryString(queryParams)}`
      );
    },
    staleTime: REPORT_STALE_TIMES.annual,
    ...options,
  });
}

/**
 * Debt Analysis (Total Debt, By Type, Payment Trend)
 */
export function useReportsDebt(
  params: ReportsDebtParams,
  options?: Omit<UseQueryOptions<ReportsDebtResponse>, "queryKey" | "queryFn">
) {
  const queryParams = useReportParams(params);
  const queryKey = reportKeys.debt(queryParams);
  const result = useQuery<ReportsDebtResponse>({
    ...options,
    ...visibilityReportOptions,
    queryKey,
    queryFn: async ({ signal }) => {
      const { USE_MOCK_DATA, getMockDebtAnalysisData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockDebtAnalysisData(queryParams) as ReportsDebtResponse;
      }
      return fetchJson<ReportsDebtResponse>(
        `/api/reports/debt${toQueryString(queryParams)}`, signal,
      );
    },
    staleTime: 0,
  });
  return useConfirmedReportRead(queryKey, result);
}

/**
 * Net Worth Changes Over Time
 */
export function useReportsNetWorthChanges(
  params: ReportsNetWorthChangesParams,
  options?: Omit<
    UseQueryOptions<ReportsNetWorthChangesResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.netWorthChanges(queryParams),
    queryFn: async () => {
      const { USE_MOCK_DATA, getMockNetWorthChangesData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockNetWorthChangesData(queryParams);
      }
      return fetchJson<ReportsNetWorthChangesResponse>(
        `/api/reports/net-worth/changes${toQueryString(queryParams)}`
      );
    },
    staleTime: REPORT_STALE_TIMES.netWorth,
    ...options,
  });
}

/**
 * Expense Classification (Fixed vs Variable vs Discretionary)
 */
export function useReportsExpenseClassification(
  params: ReportsExpenseClassificationParams,
  options?: Omit<
    UseQueryOptions<ReportsExpenseClassificationResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  return useQuery({
    queryKey: reportKeys.expenseClassification(queryParams),
    queryFn: async () => {
      const { USE_MOCK_DATA, getMockExpenseClassificationData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockExpenseClassificationData() as ReportsExpenseClassificationResponse;
      }
      return fetchJson<ReportsExpenseClassificationResponse>(
        `/api/reports/expenses/classification${toQueryString(queryParams)}`
      );
    },
    staleTime: REPORT_STALE_TIMES.spendingBreakdown,
    ...options,
  });
}

/**
 * Goals Progress
 */
export function useReportsGoalsProgress(
  params: ReportsGoalsProgressParams = {},
  options?: Omit<
    UseQueryOptions<ReportsGoalsProgressResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  const queryKey = reportKeys.goalsProgress(queryParams);
  const result = useQuery<ReportsGoalsProgressResponse>({
    ...options,
    ...visibilityReportOptions,
    queryKey,
    queryFn: async ({ signal }) => {
      const { USE_MOCK_DATA, getMockGoalsProgressData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockGoalsProgressData() as ReportsGoalsProgressResponse;
      }
      const report = await fetchJson<ReportsGoalsProgressResponse>(`/api/reports/goals/progress${toQueryString(queryParams)}`, signal);
      if (!Array.isArray(report?.goals)) throw new Error("Invalid goals progress response");
      return report;
    },
    staleTime: 0,
  });
  return useConfirmedReportRead(queryKey, result);
}

/**
 * Subcategory Breakdown
 */
export function useReportsSubcategoryBreakdown(
  params: ReportsSubcategoryBreakdownParams,
  options?: Omit<
    UseQueryOptions<ReportsSubcategoryBreakdownResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  const queryKey = reportKeys.subcategoryBreakdown(queryParams);
  const result = useQuery<ReportsSubcategoryBreakdownResponse>({
    ...options,
    ...visibilityReportOptions,
    queryKey,
    queryFn: async ({ signal }) => {
      const { USE_MOCK_DATA, getMockSubcategoryBreakdownData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockSubcategoryBreakdownData(params);
      }
      return fetchJson<ReportsSubcategoryBreakdownResponse>(
        `/api/reports/spending/subcategory${toQueryString(queryParams)}`, signal,
      );
    },
    staleTime: 0,
  });
  return useConfirmedReportRead(queryKey, result);
}

/**
 * Forecast Projections
 */
export function useReportsForecast(
  params: ReportsForecastParams,
  options?: Omit<
    UseQueryOptions<ReportsForecastResponse>,
    "queryKey" | "queryFn"
  >
) {
  const queryParams = useReportParams(params);
  useCalendarYearMonth(); // An open forecast starts again when the household month turns.
  return useQuery({
    queryKey: reportKeys.forecast(queryParams, calendarMonthRange().from.slice(0, 7)),
    queryFn: async () => {
      const { USE_MOCK_DATA, getMockForecastData } = await import(
        "@/lib/mockReportsData"
      );
      if (USE_MOCK_DATA) {
        return getMockForecastData() as ReportsForecastResponse;
      }
      return fetchJson<ReportsForecastResponse>(
        `/api/reports/forecast${toQueryString(queryParams)}`
      );
    },
    staleTime: REPORT_STALE_TIMES.annual,
    ...options,
  });
}

/**
 * Get custom chart data
 */
export function useReportsCustom(
  params: ReportsCustomParams,
  options?: Omit<UseQueryOptions<ReportsCustomResponse>, "queryKey" | "queryFn">
) {
  // Today's comparison changes within the selected year even when the wire range stays fixed.
  const today = useHouseholdCalendarDay(params.showComparison === true);
  const queryKey = reportKeys.custom(today && params.from?.startsWith(today.slice(0, 5))
    ? { ...params, comparisonDay: today } : params);
  const result = useQuery<ReportsCustomResponse>({
    ...options,
    ...visibilityReportOptions,
    queryKey,
    queryFn: async ({ signal }) => {
      const queryParams = new URLSearchParams();
      if (params.chartType) queryParams.set("chartType", params.chartType);
      if (params.primaryMetric)
        queryParams.set("primaryMetric", params.primaryMetric);
      if (params.secondaryMetric)
        queryParams.set("secondaryMetric", params.secondaryMetric);
      if (params.groupBy) queryParams.set("groupBy", params.groupBy);
      if (params.period) queryParams.set("period", params.period);
      if (params.aggregation)
        queryParams.set("aggregation", params.aggregation);
      if (params.from) queryParams.set("from", params.from);
      if (params.to) queryParams.set("to", params.to);
      if (params.limit) queryParams.set("limit", String(params.limit));
      if (params.showComparison === true) queryParams.set("showComparison", "true");

      const res = await protectedFetch(`/api/reports/custom?${queryParams.toString()}`, { signal });
      await throwIfResNotOk(res);

      const json = (await res.json()) as ApiResponse<ReportsCustomResponse>;
      if (json?.success !== true) {
        throw new Error(json?.error?.message || "Custom report request failed");
      }
      const report = json.data;
      const points = report?.data;
      if (!Array.isArray(points) || !points.every(point =>
        point && typeof point.label === "string" && Number.isFinite(point.primary)
        && (point.secondary === undefined ? !params.secondaryMetric : Number.isFinite(point.secondary)),
      )) {
        throw new Error("Invalid custom report series");
      }
      return report;
    },
    staleTime: 0,
  });
  return useConfirmedReportRead(queryKey, result);
}

// ============================================================================
// UTILITY HOOKS
// ============================================================================

/**
 * Get current month date range
 *
 * @example
 * const { from, to } = useCurrentMonthRange();
 * const { data } = useReportsCashflow({ from, to, interval: "day" });
 */
export function useCurrentMonthRange(): { from: string; to: string } {
  useCalendarYearMonth();
  // NEW-15: the calendar zone's month, not the browser's or UTC's.
  return calendarMonthRange();
}

/**
 * Get current year date range
 *
 * @example
 * const { from, to } = useCurrentYearRange();
 * const { data } = useReportsNetWorth({ from, to, interval: "month" });
 */
import { useSearch } from "wouter";

/**
 * Get current year date range, respecting "year" query param
 *
 * @example
 * const { from, to, year } = useCurrentYearRange();
 * const { data } = useReportsNetWorth({ from, to, interval: "month" });
 */
export function useCurrentYearRange(): {
  from: string;
  to: string;
  year: number;
} {
  const { year: householdYear } = useCalendarYearMonth();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const yearParam = params.get("year");
  const year = yearParam
    ? parseInt(yearParam, 10)
    : householdYear;

  return {
    from: `${year}-01-01`,
    to: `${year}-12-31`,
    year,
  };
}

/**
 * Get last N months date range (rolling window)
 *
 * @example
 * const { from, to } = useLastNMonthsRange(6);
 * const { data } = useReportsCashflow({ from, to, interval: "month" });
 */
export function useLastNMonthsRange(months: number): {
  from: string;
  to: string;
} {
  const to = useCalendarDay();
  // Use the already selected calendar day for month arithmetic.
  const { from } = householdMonthRange(new Date(`${to}T00:00:00Z`), "UTC", 1 - months);
  return { from, to };
}

/**
 * Get previous period date range (for comparison)
 *
 * @example
 * const current = useCurrentMonthRange();
 * const previous = usePreviousPeriodRange(current.from, current.to);
 */
export function usePreviousPeriodRange(
  from: string,
  to: string
): { from: string; to: string } {
  const fromDate = new Date(from);
  const toDate = new Date(to);
  const daysDiff = Math.ceil(
    (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)
  );

  const prevTo = new Date(fromDate);
  prevTo.setUTCDate(prevTo.getUTCDate() - 1); // "YYYY-MM-DD" parses as UTC midnight

  const prevFrom = new Date(prevTo);
  prevFrom.setUTCDate(prevFrom.getUTCDate() - daysDiff);

  return {
    from: prevFrom.toISOString().split("T")[0],
    to: prevTo.toISOString().split("T")[0],
  };
}

// ============================================================================
// PREFETCH UTILITIES
// ============================================================================

/**
 * Prefetch dashboard reports for faster initial load
 * Call this on app mount or before navigation to dashboard
 *
 * @example
 * // In your app initialization or route loader
 * useEffect(() => {
 *   prefetchDashboardReports(queryClient);
 * }, []);
 */
export async function prefetchDashboardReports(
  queryClient: QueryClient,
  timezone?: string
): Promise<void> {
  const now = new Date();
  const monthRange = householdMonthRange(now, timezone ?? getCalendarTimeZone());
  const year = parseInt(monthRange.from.slice(0, 4), 10);

  const yearRange = {
    from: `${year}-01-01`,
    to: `${year}-12-31`,
  };

  // Prefetch common dashboard queries in parallel
  await Promise.allSettled([
    queryClient.prefetchQuery({
      queryKey: reportKeys.cashflow({
        ...monthRange,
        interval: "day",
        timezone,
      }),
      queryFn: () =>
        fetchJson<ReportsCashflowResponse>(
          `/api/reports/cashflow${toQueryString({
            ...monthRange,
            interval: "day",
            timezone,
          })}`
        ),
      staleTime: REPORT_STALE_TIMES.cashflow,
    }),

    queryClient.prefetchQuery({
      queryKey: reportKeys.spendingBreakdown({
        ...monthRange,
        groupBy: "categoryGroup",
        timezone,
      }),
      queryFn: () =>
        fetchJson<ReportsSpendingBreakdownResponse>(
          `/api/reports/spending/breakdown${toQueryString({
            ...monthRange,
            groupBy: "categoryGroup",
            timezone,
          })}`
        ),
      staleTime: REPORT_STALE_TIMES.spendingBreakdown,
    }),

    queryClient.prefetchQuery({
      queryKey: reportKeys.netWorth({
        ...yearRange,
        interval: "month",
        timezone,
      }),
      queryFn: () =>
        fetchJson<ReportsNetWorthResponse>(
          `/api/reports/net-worth${toQueryString({
            ...yearRange,
            interval: "month",
            timezone,
          })}`
        ),
      staleTime: REPORT_STALE_TIMES.netWorth,
    }),
  ]);
}

/**
 * Invalidate all report caches
 * Call this after bulk transaction imports or significant data changes
 *
 * @example
 * await importTransactions(data);
 * invalidateAllReports(queryClient);
 */
export function invalidateAllReports(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: reportKeys.all });
}

/**
 * Invalidate specific report types based on what changed
 *
 * @example
 * // After a transaction is created/updated/deleted
 * invalidateReportsForChange(queryClient, "transaction");
 */
export function invalidateReportsForChange(
  queryClient: QueryClient,
  changeType: "transaction" | "account" | "category" | "budget"
): void {
  const balanceReports = [["reports", "netWorth"], ["reports", "cashflow"]];
  const invalidationMap = {
    transaction: [
      ...balanceReports,
      ["reports", "spending"],
      ["reports", "sankey"],
      ["reports", "income"],
      ["reports", "savingsRate"],
      ["reports", "transactions"],
    ],
    account: balanceReports,
    category: [
      ["reports", "spending"],
      ["reports", "sankey"],
    ],
    budget: [], // Budgets don't affect reports currently
  };
  const confirmedActivityReports = [["reports", "annual"], ["reports", "subcategory-breakdown"], ["reports", "custom"]];
  const confirmedBalanceReports = [...confirmedActivityReports, ["reports", "debt"]];
  const confirmedInvalidationMap = {
    transaction: confirmedBalanceReports,
    account: confirmedBalanceReports,
    category: confirmedActivityReports,
    budget: [],
  };

  for (const queryKey of invalidationMap[changeType]) {
    queryClient.invalidateQueries({ queryKey });
  }
  for (const queryKey of confirmedInvalidationMap[changeType]) {
    // A second invalidation may emit no event while the first replacement is still running.
    void queryClient.cancelQueries({
      queryKey,
      predicate: query => query.state.isInvalidated && query.state.fetchStatus !== "idle",
    });
    void queryClient.invalidateQueries({ queryKey });
  }
}
