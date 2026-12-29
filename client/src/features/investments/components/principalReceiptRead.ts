import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useMemo, useRef, useSyncExternalStore } from "react";

interface ReadSnapshot<T> {
  data: T | undefined;
  status?: "pending" | "error" | "success";
  fetchStatus?: "fetching" | "paused" | "idle";
  error?: unknown;
  isError?: boolean;
  isPending?: boolean;
  isLoading?: boolean;
}

type ReceiptRead<T> = { phase: "ready"; data: T } | { phase: "failed" | "paused" | "waiting"; data?: undefined };

function read<T>(snapshot: ReadSnapshot<T> | undefined, accepts: (value: unknown) => boolean, withheld: boolean): ReceiptRead<T> {
  if (snapshot?.fetchStatus === "paused") return { phase: "paused" };
  if (snapshot?.status === "error" || snapshot?.isError || snapshot?.error) return { phase: "failed" };
  if (!snapshot || snapshot.status === "pending" || snapshot.isPending || snapshot.isLoading) return { phase: "waiting" };
  if (withheld && snapshot.fetchStatus === "fetching") return { phase: "waiting" };
  if (withheld || snapshot.data === undefined || !accepts(snapshot.data)) return { phase: "failed" };
  return { phase: "ready", data: snapshot.data };
}

export function usePrincipalReceiptRead<T>(
  client: QueryClient,
  key: QueryKey | undefined,
  observer: ReadSnapshot<T>,
  accepts: (value: unknown) => boolean,
  onRead: (data: T | undefined) => void,
) {
  const hash = key && hashKey(key);
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;

  const tracker = useMemo(() => {
    const snapshot = () => hash === undefined ? undefined : client.getQueryCache().get<T>(hash)?.state;
    // A read already in flight when the picker attaches can be an unresolved retry.
    let withheld = snapshot()?.fetchStatus === "fetching";
    return {
      snapshot,
      withheld: () => withheld,
      subscribe(notify: () => void) {
        if (hash === undefined) return () => {};
        function observe(success: boolean) {
          const state = snapshot();
          const phase = read(state, accepts, false).phase;
          // Reconnecting or manually updating cached data cannot confirm this read.
          if (success) withheld = false;
          if (!state || phase === "failed" || phase === "paused") withheld = true;
          onReadRef.current(read(state, accepts, withheld).data);
          notify();
        }
        const unsubscribe = client.getQueryCache().subscribe(event => {
          if (event.query.queryHash !== hash) return;
          if (event.type === "removed") observe(false);
          if (event.type === "updated") observe(event.action.type === "success" && !event.action.manual);
        });
        observe(false);
        return unsubscribe;
      },
    };
  }, [accepts, client, hash]);

  useSyncExternalStore(tracker.subscribe, tracker.withheld, () => false);
  const current = () => read(hash === undefined ? observer : tracker.snapshot(), accepts, tracker.withheld());
  return { ...current(), current };
}
