import { useEffect, useSyncExternalStore } from "react";
import { onlineManager, useIsMutating, useQuery, useQueryClient, type QueryCache } from "@tanstack/react-query";
import { apiCall } from "@/lib/api";
import type { HouseholdPreferences } from "@/hooks/use-settings";

export const householdPreferencesKey = ["householdPreferences"] as const;

function readRollover(preferences: unknown): boolean | undefined {
  if (preferences === null) return false;
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences) ||
    !("autoRolloverBudget" in preferences)) return undefined;
  const value = preferences.autoRolloverBudget;
  return value === null ? false : typeof value === "boolean" ? value : undefined;
}

const reconnectByCache = new WeakMap<QueryCache, ReturnType<typeof createReconnectRead>>();

function createReconnectRead(cache: QueryCache) {
  let needsRead = !onlineManager.isOnline();
  let startedOnline = false;
  let observingCache = false;
  let stopConnection: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const connectionChanged = (online: boolean) => {
    if (!online) {
      needsRead = true;
      startedOnline = false;
    }
    notify();
  };

  return {
    status: () => !onlineManager.isOnline() ? "offline" : needsRead ? "recovering" : "confirmed",
    needsRequest: () => needsRead && !startedOnline && onlineManager.isOnline(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!observingCache) {
        // Retain read evidence while the detail is closed. The session owns this query cache.
        observingCache = true;
        cache.subscribe(event => {
          const key = event.query.queryKey;
          if (!needsRead || key.length !== 1 || key[0] !== householdPreferencesKey[0]) return;
          if (event.type === "removed") startedOnline = false;
          if (event.type !== "updated") return;
          const action = event.action;
          if (action.type === "fetch" || action.type === "continue") startedOnline = onlineManager.isOnline();
          if (action.type === "success" && !action.manual && startedOnline && onlineManager.isOnline() &&
            readRollover(event.query.state.data) !== undefined) {
            needsRead = false;
            notify();
          }
        });
      }
      if (!stopConnection) {
        if (!onlineManager.isOnline()) connectionChanged(false);
        stopConnection = onlineManager.subscribe(connectionChanged);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size !== 0) return;
        stopConnection?.();
        stopConnection = undefined;
      };
    },
  };
}

function reconnectRead(cache: QueryCache) {
  let read = reconnectByCache.get(cache);
  if (!read) {
    read = createReconnectRead(cache);
    reconnectByCache.set(cache, read);
  }
  return read;
}

// GET /api/settings/preferences: household policy, readable by every member.
export async function fetchHouseholdPreferences(): Promise<HouseholdPreferences | null> {
  const result = await apiCall<{ success?: boolean; data?: { preferences?: HouseholdPreferences | null } }>(
    "/settings/preferences",
  );
  const preferences = result?.data?.preferences;
  if (result?.success !== true || preferences === undefined || readRollover(preferences) === undefined) {
    throw new Error("Invalid budget rollover preference.");
  }
  return preferences;
}

/** NEW-16: whether the household rollover switch is on; undefined while that is not known. */
export function useIsHouseholdRolloverOn(enabled: boolean): boolean | undefined {
  const client = useQueryClient();
  const reconnect = reconnectRead(client.getQueryCache());
  const connection = useSyncExternalStore(reconnect.subscribe, reconnect.status, reconnect.status);
  const writing = useIsMutating() > 0;
  const canRead = enabled && (connection !== "recovering" || (!writing && client.isMutating() === 0));
  const { data: preferences, fetchStatus, isSuccess, refetch } = useQuery({
    queryKey: householdPreferencesKey,
    queryFn: fetchHouseholdPreferences,
    enabled: canRead,
    refetchOnReconnect: "always",
  });

  useEffect(() => {
    // Reconnect can skip a disabled detail or reuse a GET started before going offline.
    // Wait for pending writes and that GET, then request a fresh read only if none started.
    if (canRead && connection === "recovering" && fetchStatus === "idle" &&
      reconnect.needsRequest() && client.isMutating() === 0) {
      void refetch({ cancelRefetch: false });
    }
  }, [canRead, client, connection, fetchStatus, reconnect, refetch]);

  return enabled && connection === "confirmed" && isSuccess && fetchStatus === "idle" ? readRollover(preferences) : undefined;
}
