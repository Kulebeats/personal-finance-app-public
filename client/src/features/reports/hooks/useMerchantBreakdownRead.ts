import { useCallback, useContext, useRef, useSyncExternalStore } from "react";
import { QueryClientContext, type Query } from "@tanstack/react-query";
import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import { useReportsSpendingBreakdown } from "@/hooks/use-reports";
import { moneyValueToDecimal } from "@/lib/money";
import { captureOperationLifetime } from "@/lib/operation-lifetime";

type Breakdown = ReportsSpendingBreakdownResponse;
type MerchantRange = { from: string; to: string; limit: number };
type Read = {
  data?: Breakdown;
  status?: "pending" | "success" | "error";
  fetchStatus?: "idle" | "fetching" | "paused";
  isLoading?: boolean;
  isFetching?: boolean;
  isPaused?: boolean;
  isError?: boolean;
  isPlaceholderData?: boolean;
  error?: unknown;
};

const breakdownKey = ["reports", "spending", "breakdown"] as const;
const primaryKeyFields = new Set(["from", "to", "groupBy", "limit", "timezone"]);
// PostgreSQL renders the merchant UUID as lowercase text in the breakdown and the CSV lookup.
const merchantUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isMoney(value: MoneyDto | undefined, currency?: string) {
  const unit = value?.currency;
  const amount = value?.amount;
  return isCurrencyCode(unit) && unit.length === 3 && (!currency || unit === currency) &&
    typeof amount === "string" && amount.trim() === amount && /^-?\d+(?:\.\d+)?$/.test(amount) && Number.isFinite(Number(amount));
}

function usable(data: Breakdown | undefined, expected?: MerchantRange): data is Breakdown {
  if (!data || !Array.isArray(data.items)) return false;
  const currency = data.range?.baseCurrency;
  if (expected && (data.groupBy !== "merchant" || data.range?.from !== expected.from || data.range?.to !== expected.to ||
    !isCurrencyCode(currency) || !data.total)) return false;
  if (currency !== undefined && (!isCurrencyCode(currency) || currency.length !== 3)) return false;
  if (data.total !== undefined && !isMoney(data.total, currency)) return false;
  if (!data.items.length && data.total && !moneyValueToDecimal(data.total).isZero()) return false;
  if (expected && data.items.length > expected.limit) return false;
  const ids = new Set<string>();
  // A merchant can be saved under a name of spaces, so a blank label is not a malformed reply.
  for (const item of data.items) {
    if (!item || typeof item.id !== "string" || !item.id.trim() || typeof item.label !== "string" ||
        (item.entityId != null && typeof item.entityId !== "string") || !isMoney(item.value, currency)) return false;
    if (expected && (
      (item.id !== "no-merchant" && (item.id.length !== 36 || !merchantUuid.test(item.id))) || ids.has(item.id) ||
      (item.entityId != null && item.entityId !== item.id) ||
      (item.entityType != null && item.entityType !== "merchant")
    )) return false;
    ids.add(item.id);
  }
  return true;
}

function phase(read: Read, withdrawn = false, expected?: MerchantRange) {
  if (read.fetchStatus === "paused" || read.isPaused) return "paused";
  if (read.isLoading || read.status === "pending") return "loading";
  if (!withdrawn && !read.isError && read.status !== "error" && !read.error && !read.isPlaceholderData && usable(read.data, expected)) {
    return "ready";
  }
  if (read.fetchStatus === "fetching" || read.isFetching) return "loading";
  return "error";
}

export function useMerchantBreakdownRead({ from, to, limit }: MerchantRange, enabled: boolean) {
  const expected = { from, to, limit };
  const result = useReportsSpendingBreakdown({ ...expected, groupBy: "merchant" }, { enabled });
  const client = useContext(QueryClientContext);
  const operation = captureOperationLifetime();
  // A failed or paused read needs a new successful response before reuse.
  const withheld = useRef(new WeakSet<Query>());

  const matches = useCallback((query: Query) => {
    const [family, report, kind, params] = query.queryKey;
    if (family !== "reports" || report !== "spending" || kind !== "breakdown" || !params || typeof params !== "object") return false;
    const identity = params as Partial<MerchantRange> & { groupBy?: string };
    return identity.groupBy === "merchant" && identity.from === from && identity.to === to && identity.limit === limit &&
      Object.entries(identity).every(([name, value]) => value === undefined || primaryKeyFields.has(name));
  }, [from, to, limit]);

  const activeQuery = () => {
    const active = client?.getQueryCache().findAll({ queryKey: breakdownKey, type: "active", predicate: matches }) ?? [];
    return active.length === 1 ? active[0] : active.find(query => query.state.data === result.data);
  };
  const getState = () => activeQuery()?.state;
  const subscribe = useCallback((notify: () => void) => {
    const cache = client?.getQueryCache();
    if (!cache) return () => {};
    const rememberRefusal = (query: Query, state: Read) => {
      if (state.fetchStatus === "paused" || state.status === "error" ||
          (state.status === "success" && !usable(state.data, { from, to, limit }))) withheld.current.add(query);
    };
    for (const query of cache.findAll({ queryKey: breakdownKey, predicate: matches })) {
      rememberRefusal(query, query.state as Read);
    }
    return cache.subscribe(event => {
      if (event.type !== "updated" || !matches(event.query)) return;
      const state = event.query.state as Read;
      if (event.action.type === "success" && !event.action.manual && usable(state.data, { from, to, limit })) {
        withheld.current.delete(event.query);
      } else {
        rememberRefusal(event.query, state);
      }
      notify();
    });
  }, [client, from, to, limit, matches]);
  useSyncExternalStore(subscribe, getState, getState);

  function currentPhase() {
    const query = activeQuery();
    const queryState = query?.state as Read | undefined;
    if (queryState?.fetchStatus === "paused") return "paused";
    if (query && queryState) {
      const livePhase = phase(queryState, withheld.current.has(query), expected);
      if (livePhase !== "ready") return livePhase;
      // A newer raw reply may reach the cache before the visible observer updates.
      if (queryState.data !== result.data) return "loading";
    }
    return phase(result, false, result.isEnabled === undefined ? undefined : expected);
  }

  const currentOperation = () => operation === captureOperationLifetime() && operation?.active !== false;
  const status = currentOperation() ? currentPhase() : "loading";
  return {
    data: enabled && status === "ready" ? result.data : undefined,
    status,
    canExport: () => enabled && currentOperation() && (result.isEnabled === undefined || !!activeQuery()) && currentPhase() === "ready",
    retry() {
      if (enabled && currentOperation() && currentPhase() === "error") {
        void result.refetch?.({ cancelRefetch: false, throwOnError: false });
      }
    },
  };
}
