/**
 * Personal-data export (R07.1, AH-08): list the caller's own exports, request
 * a new one (step-up gated; apiCall prompts and retries; the server queues it and
 * answers 202) and download a ready file through the authenticated fetch, never a
 * public URL. The list is polled while any export is queued or running.
 */
import { toastActionError } from "@/lib/actionErrorToast";
import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { onlineManager, useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import { apiCall } from "@/lib/api";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { downloadProtectedResource } from "@/lib/protected-media";
import type { PersonalExportItem } from "@shared/personal-data-export";

export const PERSONAL_EXPORTS_QUERY_KEY = ["settings", "privacy", "exports"] as const;
const listFilter = { queryKey: PERSONAL_EXPORTS_QUERY_KEY, exact: true } as const;
const requestMutationFilter = { mutationKey: ["settings", "privacy", "export-request"], exact: true } as const;
const downloadMutationFilter = { mutationKey: ["settings", "privacy", "export-download"], exact: true } as const;

/** How often the list refreshes while an export is being prepared. */
export const PERSONAL_EXPORT_POLL_MS = 2000;

interface Envelope<T> { success: boolean; data: T }

export type PersonalExportHistoryItem = Pick<PersonalExportItem,
  "id" | "status" | "fileFormat" | "createdAt" | "expiresAt" | "recordCount" | "downloadUrl"
>;

const isInProgress = (items: PersonalExportHistoryItem[] | undefined) =>
  Array.isArray(items) && items.some((item) => item?.status === "queued" || item?.status === "running");

function listNeedsRefresh(queryClient: QueryClient): boolean {
  const state = queryClient.getQueryState(PERSONAL_EXPORTS_QUERY_KEY);
  return !!state && (state.status === "error" || state.isInvalidated || state.fetchStatus !== "idle");
}

function isExportOnline() {
  return onlineManager.isOnline() && globalThis.navigator?.onLine !== false;
}

function subscribeExportConnection(listener: (online: boolean) => void) {
  const refresh = () => listener(isExportOnline());
  const disconnect = () => listener(false);
  const unsubscribe = onlineManager.subscribe(online => listener(online && globalThis.navigator?.onLine !== false));
  globalThis.window?.addEventListener("online", refresh);
  globalThis.window?.addEventListener("offline", disconnect);
  return () => {
    unsubscribe();
    globalThis.window?.removeEventListener("online", refresh);
    globalThis.window?.removeEventListener("offline", disconnect);
  };
}

const isCurrentSession = (operation: OperationLifetime | null) =>
  operation === captureOperationLifetime() && operation?.active !== false;

function useExportOrigin() {
  const [origin] = useState(() => ({ operation: captureOperationLifetime(), mounted: false }));
  useLayoutEffect(() => {
    origin.mounted = true;
    return () => { origin.mounted = false; };
  }, [origin]);
  return origin;
}

class ExportConnectionInterruptedError extends Error {
  constructor() {
    super("The connection changed before the export action could be sent.");
  }
}

interface ExportIntent {
  operation: OperationLifetime | null;
  assertBeforeSend: () => void;
}

class ExportRequestNeedsRecheck extends Error {
  constructor(readonly activeExport = false) {
    super(activeExport ? "An export is already being prepared" : "Could not confirm your export request");
  }
}

const exportIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const isExportDate = (value: unknown) => value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
const isExportCount = (value: unknown) => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

function isReadyDownload(item: PersonalExportHistoryItem): item is PersonalExportHistoryItem & { downloadUrl: string } {
  return item.status === "ready" && (item.fileFormat === "json" || item.fileFormat === "zip") &&
    typeof item.id === "string" && item.id.length === 36 && exportIdPattern.test(item.id) &&
    item.downloadUrl === `/api/settings/privacy/exports/${item.id}/download`;
}

const historyDate = z.string().datetime({ offset: true }).nullable();
// The server retains the original format on historical failed rows.
const historyItem = z.object({
  id: z.string().length(36).regex(exportIdPattern),
  status: z.enum(["queued", "running", "ready", "failed", "expired", "revoked"]),
  fileFormat: z.string(),
  createdAt: historyDate,
  expiresAt: historyDate,
  recordCount: z.number().int().safe().nonnegative().nullable(),
  downloadUrl: z.string().nullable(),
}).passthrough().refine(item => item.status === "ready" ? isReadyDownload(item) : item.downloadUrl === null);

const historyResponse = z.object({ success: z.literal(true), data: z.array(historyItem) }).refine(({ data }) =>
  new Set(data.map(item => item.id.toLowerCase())).size === data.length);

function readExportHistory(response: unknown): PersonalExportHistoryItem[] {
  const parsed = historyResponse.safeParse(response);
  if (!parsed.success) throw new Error("Your previous exports could not be loaded.");
  return parsed.data.data;
}

function readExportAcknowledgement(response: Envelope<PersonalExportItem> | undefined): PersonalExportItem {
  const item = response?.data;
  if (response?.success !== true || !item || typeof item !== "object" ||
      typeof item.id !== "string" || item.id.length !== 36 || !exportIdPattern.test(item.id) ||
      item.status !== "queued" || item.downloadUrl !== null ||
      (item.fileFormat !== "json" && item.fileFormat !== "zip") ||
      !isExportDate(item.createdAt) || !isExportCount(item.recordCount)) {
    throw new ExportRequestNeedsRecheck();
  }
  return item;
}

async function sendExportRequest(intent: ExportIntent): Promise<PersonalExportItem> {
  intent.assertBeforeSend();
  let outstanding = false;
  let response: Envelope<PersonalExportItem> | undefined;
  try {
    response = await apiCall<Envelope<PersonalExportItem> | undefined>(
      "/settings/privacy/export", { method: "POST", body: "{}" }, true, false, intent.operation, phase => {
        // A refused POST cannot have queued the export. Check consent again before prompting or retrying.
        if (phase === "refused") outstanding = false;
        intent.assertBeforeSend();
        if (phase === "send") outstanding = true;
      },
    );
  } catch (error) {
    if (error instanceof StaleOperationError) throw error;
    const status = (error as { status?: number } | null)?.status;
    if (status === 409) throw new ExportRequestNeedsRecheck(true);
    if (outstanding && (status === undefined || status === 408 || status >= 500)) throw new ExportRequestNeedsRecheck();
    throw error;
  }
  return readExportAcknowledgement(response);
}

function startExportAction(origin: ReturnType<typeof useExportOrigin>, execute: (intent: ExportIntent) => Promise<unknown>) {
  if (!origin.mounted || !isCurrentSession(origin.operation) || !isExportOnline()) return;

  // Latch even a brief disconnect while TanStack, CSRF or step-up is still preparing a send.
  let disconnected = false;
  const stopListening = subscribeExportConnection(online => { if (!online) disconnected = true; });
  const assertBeforeSend = () => {
    if (!origin.mounted || !isCurrentSession(origin.operation)) throw new StaleOperationError();
    if (disconnected || !isExportOnline()) throw new ExportConnectionInterruptedError();
  };
  void execute({ operation: origin.operation, assertBeforeSend }).finally(stopListening).catch(() => {
    // The mutation's error callback handles feedback.
  });
}

function currentReadyExport(queryClient: QueryClient, item: PersonalExportHistoryItem) {
  const history = queryClient.getQueryData<PersonalExportHistoryItem[]>(PERSONAL_EXPORTS_QUERY_KEY);
  const current = Array.isArray(history) ? history.find(row => row?.id === item.id) : undefined;
  return current && isReadyDownload(current) && current.downloadUrl === item.downloadUrl ? current : undefined;
}

export function usePersonalExports() {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: PERSONAL_EXPORTS_QUERY_KEY,
    queryFn: async () => readExportHistory(await apiCall<unknown>("/settings/privacy/exports")),
    refetchInterval: (query) => (isInProgress(query.state.data) ? PERSONAL_EXPORT_POLL_MS : false),
  });
  // Invalidation can outlive a mutation or occur while this card is unmounted.
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
  const getSnapshot = useCallback(() => listNeedsRefresh(queryClient), [queryClient]);
  const needsRefresh = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const online = useSyncExternalStore(subscribeExportConnection, isExportOnline, isExportOnline);
  return { ...list, online, needsRefresh: needsRefresh || list.fetchStatus !== "idle" };
}

export function useRequestPersonalExport() {
  const queryClient = useQueryClient();
  const origin = useExportOrigin();
  const { mutateAsync } = useMutation({
    mutationKey: requestMutationFilter.mutationKey,
    networkMode: "always",
    retry: false,
    meta: { suppressErrorToast: true },
    mutationFn: sendExportRequest,
    onSuccess: async (item, { operation }) => {
      if (!isCurrentSession(operation)) return;
      // Invalidation alone lets an earlier read publish to an inactive list.
      await queryClient.cancelQueries(listFilter);
      if (!isCurrentSession(operation)) return;
      toast.success("Your data export is being prepared. It will appear below when it is ready");
      // Seed polling without clearing a failed list read. Only the next GET can verify the list.
      const list = queryClient.getQueryCache().find<PersonalExportHistoryItem[]>(listFilter);
      list?.setState({ data: [item, ...(list.state.data ?? []).filter((existing) => existing.id !== item.id)] });
      void queryClient.invalidateQueries(listFilter);
    },
    onError: async (error, { operation }) => {
      if (!isCurrentSession(operation) || error instanceof StaleOperationError) return;
      if (error instanceof ExportRequestNeedsRecheck) {
        await queryClient.cancelQueries(listFilter);
        if (!isCurrentSession(operation)) return;
        const description = error.activeExport ? "Check the export list for its status." : "Check the export list before requesting another.";
        toast.error(error.message, { description });
        void queryClient.invalidateQueries(listFilter);
        return;
      }
      toastActionError("Could not create your data export", error,
        error instanceof ExportConnectionInterruptedError ? "Reconnect and select Export my data again." : undefined);
    },
  });
  const isPending = useIsMutating(requestMutationFilter) > 0;
  return {
    isPending,
    request: () => {
      if (!listNeedsRefresh(queryClient) && queryClient.isMutating(requestMutationFilter) === 0) {
        startExportAction(origin, mutateAsync);
      }
    },
  };
}

export function useDownloadPersonalExport() {
  const queryClient = useQueryClient();
  const origin = useExportOrigin();
  const { mutateAsync } = useMutation({
    mutationKey: downloadMutationFilter.mutationKey,
    networkMode: "always",
    retry: false,
    meta: { suppressErrorToast: true },
    mutationFn: async ({ item, intent }: { item: PersonalExportHistoryItem; intent: ExportIntent }) => {
      intent.assertBeforeSend();
      if (listNeedsRefresh(queryClient)) return;
      const current = currentReadyExport(queryClient, item);
      if (current) await downloadProtectedResource(current.downloadUrl);
    },
    onError: async (error, { intent }) => {
      if (!isCurrentSession(intent.operation) || error instanceof StaleOperationError) return;
      const interrupted = error instanceof ExportConnectionInterruptedError;
      if (!interrupted) {
        await queryClient.cancelQueries(listFilter);
        if (!isCurrentSession(intent.operation)) return;
      }
      toastActionError("Could not download your data export", error,
        interrupted ? "Reconnect and select Download again." : undefined);
      if (interrupted) return;
      // Keep downloads disabled while the list rechecks the failed download's status.
      await queryClient.invalidateQueries(listFilter);
    },
  });
  const isPending = useIsMutating(downloadMutationFilter) > 0;
  return {
    isPending,
    download: (item: PersonalExportHistoryItem) => {
      // A click can arrive before the refreshed list or disabled buttons render.
      if (listNeedsRefresh(queryClient) || queryClient.isMutating(downloadMutationFilter) > 0) return;
      const current = currentReadyExport(queryClient, item);
      if (current) startExportAction(origin, intent => mutateAsync({ item: current, intent }));
    },
  };
}
