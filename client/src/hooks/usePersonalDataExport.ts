/**
 * Personal-data export (R07.1, AH-08): list the caller's own exports, request
 * a new one (step-up gated; apiCall prompts and retries; the server queues it and
 * answers 202) and download a ready file through the authenticated fetch, never a
 * public URL. The list is polled while any export is queued or running.
 */
import { toastActionError } from "@/lib/actionErrorToast";
import { useCallback, useSyncExternalStore } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiCall } from "@/lib/api";
import { downloadProtectedResource } from "@/lib/protected-media";
import type { PersonalExportItem } from "@shared/personal-data-export";

export const PERSONAL_EXPORTS_QUERY_KEY = ["settings", "privacy", "exports"] as const;
const listFilter = { queryKey: PERSONAL_EXPORTS_QUERY_KEY, exact: true } as const;
const requestMutationFilter = { mutationKey: ["settings", "privacy", "export-request"], exact: true } as const;
const downloadMutationFilter = { mutationKey: ["settings", "privacy", "export-download"], exact: true } as const;

/** How often the list refreshes while an export is being prepared. */
export const PERSONAL_EXPORT_POLL_MS = 2000;

interface Envelope<T> { success: boolean; data: T }

const isInProgress = (items: PersonalExportItem[] | undefined) =>
  items?.some((item) => item.status === "queued" || item.status === "running") ?? false;

function listNeedsRefresh(queryClient: QueryClient): boolean {
  const state = queryClient.getQueryState(PERSONAL_EXPORTS_QUERY_KEY);
  return !!state && (state.status === "error" || state.isInvalidated || state.fetchStatus !== "idle");
}

export function usePersonalExports() {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: PERSONAL_EXPORTS_QUERY_KEY,
    queryFn: async () => (await apiCall<Envelope<PersonalExportItem[]>>("/settings/privacy/exports")).data,
    refetchInterval: (query) => (isInProgress(query.state.data) ? PERSONAL_EXPORT_POLL_MS : false),
  });
  // Invalidation can outlive a mutation or occur while this card is unmounted.
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
  const getSnapshot = useCallback(() => listNeedsRefresh(queryClient), [queryClient]);
  const needsRefresh = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...list, needsRefresh: needsRefresh || list.fetchStatus !== "idle" };
}

export function useRequestPersonalExport() {
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationKey: requestMutationFilter.mutationKey,
    mutationFn: async () =>
      (await apiCall<Envelope<PersonalExportItem>>("/settings/privacy/export", { method: "POST", body: "{}" })).data,
    onSuccess: (item) => {
      toast.success("Your data export is being prepared. It will appear below when it is ready");
      // Seed polling without clearing a failed list read. Only the next GET can verify the list.
      const list = queryClient.getQueryCache().find<PersonalExportItem[]>(listFilter);
      list?.setState({ data: [item, ...(list.state.data ?? []).filter((existing) => existing.id !== item.id)] });
      void queryClient.invalidateQueries(listFilter);
    },
    onError: (error: Error) => {
      toastActionError("Could not create your data export", error);
    },
  });
  const isPending = useIsMutating(requestMutationFilter) > 0;
  return {
    isPending,
    request: () => {
      if (!listNeedsRefresh(queryClient) && queryClient.isMutating(requestMutationFilter) === 0) mutate();
    },
  };
}

export function useDownloadPersonalExport() {
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationKey: downloadMutationFilter.mutationKey,
    mutationFn: async (item: PersonalExportItem) => {
      if (!item.downloadUrl) throw new Error("This export can no longer be downloaded");
      await downloadProtectedResource(item.downloadUrl);
    },
    onError: async (error: Error) => {
      toastActionError("Could not download your data export", error);
      // Keep downloads disabled while the list rechecks the failed download's status.
      await queryClient.invalidateQueries(listFilter);
    },
  });
  const isPending = useIsMutating(downloadMutationFilter) > 0;
  return {
    isPending,
    download: (item: PersonalExportItem) => {
      // A click can arrive before the refreshed list or disabled buttons render.
      if (listNeedsRefresh(queryClient) || queryClient.isMutating(downloadMutationFilter) > 0) return;
      const current = queryClient.getQueryData<PersonalExportItem[]>(PERSONAL_EXPORTS_QUERY_KEY)?.find(({ id }) => id === item.id);
      if (current?.status === "ready" && current.downloadUrl === item.downloadUrl) mutate(current);
    },
  };
}
