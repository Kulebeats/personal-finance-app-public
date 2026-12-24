import { useLayoutEffect } from "react";
import { useQueryClient, type QueryCache, type QueryKey } from "@tanstack/react-query";
import type { ApiError } from "@/lib/api";
import { goalDependentReadState } from "./GoalDependentRead";

type DetailQuery = Parameters<typeof goalDependentReadState>[0] & {
  data: unknown;
  error: unknown;
  isPlaceholderData: boolean;
};

type ReadAuthority = { refused: boolean; verifiedData: unknown };
const authorityByQuery = new WeakMap<object, ReadAuthority>();
const observedCaches = new WeakSet<QueryCache>();

function isRefusal(error: unknown): boolean {
  const status = (error as ApiError | undefined | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

function observeSettledReads(cache: QueryCache) {
  if (observedCaches.has(cache)) return;
  observedCaches.add(cache);
  // The session owns this cache. Track accepted query outcomes even while the
  // detail tabs are closed or an observer has not yet rendered the response.
  cache.subscribe((event) => {
    if (event.type !== "updated") return;
    const authority = authorityByQuery.get(event.query);
    if (!authority) return;
    if (event.action.type === "error" && isRefusal(event.action.error)) {
      authority.refused = true;
      authority.verifiedData = undefined;
    } else if (event.action.type === "success" && !event.action.manual) {
      // TanStack emits this only for the accepted response. A canceled reply
      // or a manual cache write cannot restore access.
      authority.refused = false;
      authority.verifiedData = event.query.state.data;
    }
  });
}

export function useGoalDetailRead(key: QueryKey | undefined, query: DetailQuery, rows: unknown) {
  const cache = useQueryClient().getQueryCache();
  const entry = key && cache.find({ queryKey: key, exact: true });
  useLayoutEffect(() => {
    if (!entry || authorityByQuery.has(entry)) return;
    observeSettledReads(cache);
    const { status, error, data } = entry.state;
    authorityByQuery.set(entry, {
      refused: isRefusal(error),
      verifiedData: status === "success" ? data : undefined,
    });
  }, [cache, entry]);

  const read = goalDependentReadState(query, rows);
  const authority = entry ? authorityByQuery.get(entry) : undefined;
  const canUseRows = Array.isArray(rows) && !query.isPlaceholderData &&
    !isRefusal(query.error) && !authority?.refused;
  const hasVerifiedData = authority ? authority.verifiedData === query.data : read.status === "ready";
  const canShowRows = canUseRows && hasVerifiedData;
  const verified = read.status === "ready" && canShowRows && entry?.state.isInvalidated !== true;

  return {
    ...read,
    status: read.status === "ready" && !verified ? "unavailable" as const : read.status,
    canShowRows,
    showRetainedRows: canShowRows && !verified,
  };
}
