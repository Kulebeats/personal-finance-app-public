import { useCallback, useContext, useSyncExternalStore } from "react";
import { QueryClientContext, type Query, type UseQueryResult } from "@tanstack/react-query";
import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type { ReportsSpendingBreakdownResponse, ReportsSpendingTrendResponse } from "@shared/reports";
import { useReportsSpendingBreakdown, useReportsSpendingTrend } from "@/hooks/use-reports";
import { moneyValueToDecimal } from "@/lib/money";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import type { MerchantPanelRead } from "../components/merchants.types";

type Range = { from: string; to: string };
type Panel = "breakdown" | "trend";
type Validator<T> = (data: T | undefined, expected?: Range) => boolean;
type ReadState = {
  status?: "pending" | "success" | "error";
  fetchStatus?: "idle" | "fetching" | "paused";
  isError?: boolean;
  isFetching?: boolean;
  error?: unknown;
};

const CATEGORY_LIMIT = 12;
const categoryKey = { groupBy: "merchantCategory", limit: CATEGORY_LIMIT } as const;
const withheldAt = new WeakMap<Query, number>();

function validRange(range: (Range & { baseCurrency: string }) | undefined, expected: Range) {
  return range?.from === expected.from && range.to === expected.to &&
    isCurrencyCode(range.baseCurrency) && range.baseCurrency.length === 3;
}

function isMoney(value: MoneyDto | undefined, currency?: string) {
  return !!value && isCurrencyCode(value.currency) && value.currency.length === 3 &&
    (currency === undefined || value.currency === currency) && typeof value.amount === "string" &&
    /^-?\d+(?:\.\d+)?$/.test(value.amount) && value.amount.trim() === value.amount &&
    Number.isFinite(Number(value.amount));
}

function validCategories(data: ReportsSpendingBreakdownResponse | undefined, expected?: Range) {
  if (!data || !Array.isArray(data.items)) return false;
  if (expected && (data.groupBy !== "merchantCategory" || !validRange(data.range, expected) ||
    !data.total || data.items.length > CATEGORY_LIMIT)) return false;
  const currency = data.range?.baseCurrency;
  if (data.total !== undefined && !isMoney(data.total, currency)) return false;
  if (data.items.length === 0 && data.total && !moneyValueToDecimal(data.total).isZero()) return false;

  const ids = new Set<string>();
  for (const item of data.items) {
    // Category IDs are stored category text, which can include whitespace or be empty.
    if (!item || typeof item.id !== "string" || typeof item.label !== "string" ||
      !isMoney(item.value, currency) || ids.has(item.id) ||
      (item.color != null && typeof item.color !== "string") ||
      (expected && ((item.entityId != null && item.entityId !== item.id) ||
        (item.entityType != null && item.entityType !== "merchantCategory")))) return false;
    ids.add(item.id);
  }
  return true;
}

function validTrend(data: ReportsSpendingTrendResponse | undefined, expected?: Range) {
  if (!data || !Array.isArray(data.series)) return false;
  const currency = data.range?.baseCurrency;
  if (expected && (!validRange(data.range, expected) || data.range.interval !== "month" ||
    data.compare !== "none" || !isMoney(data.totals?.current, currency))) return false;
  if (data.totals !== undefined && !isMoney(data.totals?.current, currency)) return false;
  if (data.series.length === 0 && data.totals && !moneyValueToDecimal(data.totals.current).isZero()) return false;

  let priorDate = "";
  for (const point of data.series) {
    if (!point || typeof point.date !== "string" || !isMoney(point.current, currency)) return false;
    if (expected && (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(point.date) || point.date.length !== 10 ||
      point.date < `${expected.from.slice(0, 7)}-01` || point.date > expected.to || point.date <= priorDate)) return false;
    priorDate = point.date;
  }
  return true;
}

function readStatus(read: ReadState, usable: boolean): MerchantPanelRead["status"] {
  if (read.fetchStatus === "paused") return "paused";
  if (read.status === "pending") return "loading";
  if (usable && read.status !== "error" && !read.isError && !read.error) return "ready";
  return read.fetchStatus === "fetching" || read.isFetching ? "loading" : "error";
}

function usePanelRead<T>(
  result: UseQueryResult<T>, { from, to }: Range, panel: Panel, merchantId: string | null,
  enabled: boolean, validate: Validator<T>,
) {
  const client = useContext(QueryClientContext);
  const cache = client?.getQueryCache();
  const operation = captureOperationLifetime();
  const expected = { from, to };

  // Match the mounted observer's scope. The shared report hook adds the viewing timezone.
  const matches = useCallback((query: Query) => {
    const [root, report, kind, params] = query.queryKey;
    if (root !== "reports" || report !== "spending" || kind !== panel || !params || typeof params !== "object") return false;
    const scope = params as Record<string, unknown>;
    if (scope.from !== from || scope.to !== to) return false;
    const panelParams = panel === "breakdown" ? categoryKey : { interval: "month", merchantId };
    return Object.entries(panelParams).every(([name, value]) => scope[name] === value) &&
      Object.entries(scope).every(([name, value]) => value === undefined ||
        name === "from" || name === "to" || name === "timezone" || Object.hasOwn(panelParams, name));
  }, [from, to, panel, merchantId]);

  const findQuery = () => {
    if (!enabled) return undefined;
    const queries = cache?.findAll({ type: "active", predicate: matches });
    if (queries?.length === 1) return queries[0];
    return queries?.find(query => result.data !== undefined && query.state.data === result.data);
  };
  const readState = () => findQuery()?.state;
  const subscribe = useCallback((notify: () => void) => {
    if (!cache || !enabled) return () => {};
    const rememberPause = (query: Query) => {
      if (query.state.fetchStatus === "paused") withheldAt.set(query, query.state.dataUpdateCount);
    };
    cache.findAll({ type: "active", predicate: matches }).forEach(rememberPause);
    return cache.subscribe(event => {
      if (!matches(event.query)) return;
      if (event.type === "updated") rememberPause(event.query);
      notify();
    });
  }, [cache, enabled, matches]);
  useSyncExternalStore(subscribe, readState, readState);

  const status = (): MerchantPanelRead["status"] => {
    if (!enabled || operation !== captureOperationLifetime() || operation?.active === false) return "loading";
    const query = findQuery();
    if (query) {
      const { state } = query;
      // A resume can change fetchStatus to fetching before React observes the pause.
      const withheld = withheldAt.get(query) === state.dataUpdateCount;
      const liveStatus = readStatus(state, !withheld && validate(state.data as T | undefined, expected));
      if (liveStatus !== "ready") return liveStatus;
      if (state.data !== result.data) return "loading";
    }
    if (result.isPaused) return "paused";
    if (result.isLoading) return "loading";
    return readStatus(result, !result.isPlaceholderData && validate(result.data,
      result.isEnabled === undefined ? undefined : expected));
  };

  function retry() {
    if (status() !== "error") return;
    const query = findQuery();
    if (query) {
      void client?.refetchQueries({ queryKey: query.queryKey, exact: true, type: "active" }, { cancelRefetch: false });
    } else if (result.isEnabled === undefined) {
      void result.refetch?.({ cancelRefetch: false, throwOnError: false });
    }
  }
  const read: MerchantPanelRead = { status: status(), retry: typeof result.refetch === "function" ? retry : undefined };
  return { data: read.status === "ready" ? result.data : undefined, read };
}

export function useMerchantCategories(range: Range, enabled: boolean) {
  const result = useReportsSpendingBreakdown({ ...range, ...categoryKey }, { enabled });
  return usePanelRead(result, range, "breakdown", null, enabled, validCategories);
}

export function useSelectedMerchantTrend(range: Range, merchantId: string | null, enabled: boolean) {
  const active = enabled && merchantId !== null;
  const result = useReportsSpendingTrend({ ...range, interval: "month", merchantId: merchantId ?? undefined }, { enabled: active });
  return usePanelRead(result, range, "trend", merchantId, active, validTrend);
}
