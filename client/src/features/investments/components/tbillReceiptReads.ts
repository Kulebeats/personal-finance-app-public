import { useCallback, useLayoutEffect, useReducer, useRef } from "react";
import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { Account } from "@/lib/api";
import type { OperationLifetime } from "@/lib/operation-lifetime";
import { isReceiptId } from "./tbillReceiptEvidence";

export function eligibleReceiptAccounts(rows: Account[], lifetime: OperationLifetime) {
  const origin = lifetime.expectations;
  return rows.filter(account => account && isReceiptId(account.id) && typeof account.name === "string" &&
    account.currency === "ZMW" && account.isAsset === true && !account.isArchived && !account.isHidden &&
    !account.deletedAt && (!origin?.household || account.householdId === origin.household) &&
    (!account.isPrivate || account.ownerUserId === origin?.subject));
}

interface ReceiptRead<T> {
  rows: T[] | undefined;
  phase: "ready" | "waiting" | "failed";
  withdrawn: boolean;
  fromQuery: boolean;
}

const seenQueries = new WeakMap<QueryClient, Set<string>>();

export function useReceiptRead<T>(
  client: QueryClient, key: QueryKey, fallback?: T[], onChange?: (read: ReceiptRead<T>) => void,
) {
  const hash = hashKey(key);
  const withdrawn = useRef(false);
  const latest = useRef({ fallback, onChange });
  const [, rerender] = useReducer(count => count + 1, 0);

  const current = useCallback((): ReceiptRead<T> => {
    const state = client.getQueryCache().get<T[]>(hash)?.state;
    const seen = seenQueries.get(client)?.has(hash);
    if (!state && !seen && latest.current.fallback) {
      return { phase: "ready", rows: latest.current.fallback, withdrawn: false, fromQuery: false };
    }
    const rows = Array.isArray(state?.data) ? state.data : undefined;
    const failed = state?.status === "error" || (state?.status === "success" && !rows) || (!state && seen);
    const hidden = withdrawn.current || failed || state?.fetchStatus === "paused";
    const ready = !!rows && !hidden && !state?.isInvalidated && state?.fetchStatus === "idle";
    return {
      phase: ready ? "ready" : hidden && (!state || state.fetchStatus === "idle") ? "failed" : "waiting",
      rows: hidden ? undefined : rows,
      withdrawn: hidden,
      fromQuery: !!state || !!seen,
    };
  }, [client, hash]);

  useLayoutEffect(() => {
    latest.current = { fallback, onChange };
  });

  useLayoutEffect(() => {
    const cache = client.getQueryCache();
    const seen = seenQueries.get(client) ?? new Set<string>();
    seenQueries.set(client, seen);
    const sample = (readSucceeded = false) => {
      if (readSucceeded) withdrawn.current = false;
      withdrawn.current ||= current().withdrawn;
      latest.current.onChange?.(current());
    };
    if (cache.get(hash)) seen.add(hash);
    sample();
    return cache.subscribe(event => {
      if (event.query.queryHash !== hash || !["added", "updated", "removed"].includes(event.type)) return;
      seen.add(hash);
      sample(event.type === "updated" && event.action.type === "success" && !event.action.manual);
      rerender();
    });
  }, [client, current, hash]);

  return current;
}
