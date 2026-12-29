import { useCallback, useContext, useRef, useSyncExternalStore } from "react";
import { hashKey, QueryClientContext } from "@tanstack/react-query";
import { useReportsExports } from "@/hooks/use-reports";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import type { ReportsExportsResponse } from "@shared/reports";

const params = { limit: 25 };
// The same exact key as reportKeys.exports(params).
const list = { queryKey: ["reports", "exports", params] as const, exact: true };
const queryHash = hashKey(list.queryKey);
const unavailable = new Error("Unable to load export history.");

export function isCurrentExportOperation(operation: OperationLifetime | null): boolean {
  return operation === captureOperationLifetime() && operation?.active !== false;
}

function validHistory(value: ReportsExportsResponse | undefined): value is ReportsExportsResponse {
  const rows = value?.exports;
  return Array.isArray(rows) && rows.every(item => item &&
    typeof item.id === "string" && item.id.match(/^[\w-]+$/)?.[0] === item.id &&
    typeof item.exportType === "string" && !!item.exportType.trim() &&
    typeof item.status === "string" && !!item.status.trim() &&
    typeof item.createdAt === "string" && (item.createdAt === "" || Number.isFinite(Date.parse(item.createdAt))) &&
    (item.dateRangeStart == null || typeof item.dateRangeStart === "string") &&
    (item.dateRangeEnd == null || typeof item.dateRangeEnd === "string") &&
    (item.recordCount == null || (Number.isInteger(item.recordCount) && item.recordCount >= 0)));
}

type HistoryRead = {
  data?: ReportsExportsResponse;
  status?: "pending" | "success" | "error";
  fetchStatus?: "idle" | "fetching" | "paused";
  isLoading?: boolean;
  isPaused?: boolean;
  isFetching?: boolean;
  isPending?: boolean;
  isError?: boolean;
  isInvalidated?: boolean;
  error?: unknown;
};

function readPhase(read: HistoryRead, needsRead = false) {
  if (read.fetchStatus === "paused" || read.isPaused) return "paused";
  if (read.fetchStatus === "fetching" || read.isFetching || read.isLoading || read.isPending || read.status === "pending") return "loading";
  if (needsRead || read.isInvalidated || read.isError || read.status === "error" || read.error || !validHistory(read.data)) {
    return "error";
  }
  return "ready";
}

export function useReportExportHistory(enabled: boolean) {
  const history = useReportsExports(params, { enabled });
  const client = useContext(QueryClientContext);
  const operation = captureOperationLifetime();
  // Cancelling a recheck can restore an older successful cache state.
  const needsRead = useRef(false);
  const getState = useCallback(() => client?.getQueryState<ReportsExportsResponse>(list.queryKey), [client]);
  const subscribe = useCallback((notify: () => void) => {
    const cache = client?.getQueryCache();
    if (!cache) return () => {};
    const initial = getState();
    if (initial && readPhase(initial) !== "ready") needsRead.current = true;
    return cache.subscribe(event => {
      if (event.query.queryHash !== queryHash) return;
      if (event.type === "removed") needsRead.current = true;
      if (event.type !== "updated" && event.type !== "removed" && event.type !== "added") return;
      const state = getState();
      if (state && readPhase(state) !== "ready") needsRead.current = true;
      else if (event.type === "updated" && event.action.type === "success" && !event.action.manual) needsRead.current = false;
      notify();
    });
  }, [client, getState]);
  const state = useSyncExternalStore(subscribe, getState, getState);
  const phase = readPhase(state ?? history, needsRead.current);

  function refetch() {
    return history.refetch?.({ cancelRefetch: false, throwOnError: false });
  }

  return {
    data: phase === "ready" && isCurrentExportOperation(operation) ? (state ?? history).data : undefined,
    loading: phase === "loading",
    paused: phase === "paused",
    error: phase === "error" ? unavailable : null,
    retry() {
      if (!enabled || !isCurrentExportOperation(operation) || readPhase(getState() ?? history, needsRead.current) !== "error") return;
      void refetch();
    },
    canDownload(id: string) {
      if (!enabled || !isCurrentExportOperation(operation)) return false;
      const read = getState() ?? history;
      return readPhase(read, needsRead.current) === "ready" &&
        read.data?.exports.some(item => item.id === id && item.status === "completed") === true;
    },
    async refreshAfterCreation(origin: OperationLifetime | null) {
      if (!client || operation !== origin || !isCurrentExportOperation(origin)) return;
      needsRead.current = true;
      await client.cancelQueries(list);
      if (!isCurrentExportOperation(origin)) return;
      await client.invalidateQueries({ ...list, refetchType: "none" });
      // Refetch the same observer even when the history panel is closed.
      if (isCurrentExportOperation(origin)) void refetch();
    },
  };
}
