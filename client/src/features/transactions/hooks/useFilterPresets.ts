/**
 * useFilterPresets Hook
 *
 * React Query hooks for managing saved filter presets.
 * Allows users to save, load, and manage filter combinations.
 *
 * @module features/transactions/hooks/useFilterPresets
 */
import { useCallback, useSyncExternalStore } from "react";
import { replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  isHouseholdActionOnline, subscribeHouseholdConnectivity, useHouseholdActionMutation,
} from "@/hooks/household-action-online";
import { apiCall, type ApiError } from "@/lib/api";
import { captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";

// Types
export interface FilterPreset {
  id: string;
  householdId: string;
  userId: string;
  name: string;
  context: "transactions" | "reports" | "budget" | "cashflow";
  /** Untyped JSON from the API; read it with presetToTransactionFilters. */
  filters: Record<string, unknown>;
  isDefault: boolean;
  isShared: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateFilterPresetInput {
  name: string;
  context: FilterPreset["context"];
  filters: Record<string, unknown>;
  isDefault?: boolean;
  isShared?: boolean;
}

export interface UpdateFilterPresetInput {
  name?: string;
  filters?: Record<string, unknown>;
  isDefault?: boolean;
  isShared?: boolean;
}

// Query keys
export const filterPresetKeys = {
  all: ["filter-presets"] as const,
  list: (context?: string) =>
    context
      ? ([...filterPresetKeys.all, "list", context] as const)
      : ([...filterPresetKeys.all, "list"] as const),
  detail: (id: string) => [...filterPresetKeys.all, "detail", id] as const,
  default: (context: string) =>
    [...filterPresetKeys.all, "default", context] as const,
};

type PresetReply<T> = { success: true; data: T };
type PresetListReply = PresetReply<FilterPreset[]> & { readOperationId: number | null };
type PresetWriteCheck = { verifyCurrent?: () => boolean };
type PresetReadStatus = "loading" | "offline" | "error" | "ready";

export interface PresetReadControls {
  status: PresetReadStatus;
  isCurrent: (preset?: FilterPreset) => boolean;
  retry: () => void;
}

export const presetReadMessage = {
  loading: "Loading saved presets…",
  offline: "Connect to the internet to load saved presets.",
  error: "Saved presets could not be loaded.",
};

function usePresetOnline() {
  return useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
}

function isPreset(value: unknown): value is FilterPreset {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<FilterPreset>;
  return typeof row.id === "string" && row.id.length > 0
    && typeof row.name === "string" && row.name.length > 0
    && typeof row.householdId === "string" && typeof row.userId === "string"
    && !!row.context && ["transactions", "reports", "budget", "cashflow"].includes(row.context)
    && !!row.filters && typeof row.filters === "object" && !Array.isArray(row.filters);
}

function visibleInScope(row: FilterPreset, operation: OperationLifetime | null, context?: string, owned = false) {
  const expected = operation?.expectations;
  return (!context || row.context === context)
    && (!expected?.household || row.householdId === expected.household)
    && (!expected || row.userId === expected.subject || (!owned && row.isShared === true));
}

export function useFilterPresets(context?: string) {
  const queryClient = useQueryClient();
  const online = usePresetOnline();
  const operation = captureOperationLifetime();
  const queryKey = filterPresetKeys.list(context);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const url = context ? `/filter-presets?context=${encodeURIComponent(context)}` : "/filter-presets";
      const response = await apiCall<PresetReply<FilterPreset[]>>(url, { signal }, false, false, operation);
      if (response?.success !== true || !Array.isArray(response.data)
        || !response.data.every(row => isPreset(row) && visibleInScope(row, operation, context))) {
        throw new Error("Invalid filter preset list.");
      }
      return { ...response, readOperationId: operation?.id ?? null };
    },
    select: (data) => data.data,
    staleTime: 5 * 60 * 1000,
  });

  const status: PresetReadStatus = (() => {
    if (!online || query.fetchStatus === "paused") return "offline";
    if (query.fetchStatus === "fetching" || query.isPending) return "loading";
    return query.isSuccess ? "ready" : "error";
  })();
  // Preserve only the confirmed snapshot from an ordinary refresh for the disabled menu.
  const refreshingSnapshot = status === "loading" && query.isSuccess
    ? queryClient.getQueryState<PresetListReply>(queryKey)
    : undefined;
  const refreshingPresets = refreshingSnapshot?.status === "success"
    && refreshingSnapshot.fetchStatus === "fetching"
    && !refreshingSnapshot.isInvalidated
    && refreshingSnapshot.data?.readOperationId === (operation?.id ?? null)
    ? query.data
    : undefined;
  const read: PresetReadControls = {
    status,
    isCurrent(preset) {
      if (operation !== captureOperationLifetime() || !isHouseholdActionOnline()) return false;
      const state = queryClient.getQueryState<PresetReply<FilterPreset[]>>(queryKey);
      return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated
        && Array.isArray(state.data?.data)
        && (!preset || state.data.data.some(row => row.id === preset.id && replaceEqualDeep(row, preset) === row));
    },
    retry() {
      if (operation === captureOperationLifetime() && isHouseholdActionOnline()) {
        void query.refetch({ cancelRefetch: false });
      }
    },
  };
  return { ...query, data: status === "ready" ? query.data : undefined, read, refreshingPresets };
}

export function useDefaultFilterPreset(context: string) {
  const queryClient = useQueryClient();
  const online = usePresetOnline();
  const operation = captureOperationLifetime();
  const query = useQuery({
    queryKey: filterPresetKeys.default(context),
    queryFn: async ({ signal }) => {
      const response = await apiCall<PresetReply<FilterPreset | null>>(
        `/filter-presets/default/${encodeURIComponent(context)}`, { signal }, false, false, operation,
      );
      const preset = response?.data;
      const confirmed = preset === null
        || (isPreset(preset) && preset.isDefault === true && visibleInScope(preset, operation, context, true));
      if (response?.success !== true || !confirmed) {
        throw new Error("Invalid default filter preset.");
      }
      return response;
    },
    select: (data) => data.data,
    staleTime: 5 * 60 * 1000,
  });
  const isSuccess = online && query.isSuccess && query.fetchStatus === "idle";
  const getConfirmedDefault = useCallback(() => {
    if (operation !== captureOperationLifetime() || !isHouseholdActionOnline()) return undefined;
    const state = queryClient.getQueryState<PresetReply<FilterPreset | null>>(filterPresetKeys.default(context));
    if (state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated) {
      return state.data?.data;
    }
  }, [context, operation, queryClient]);
  const { refetch } = query;
  const retryDefault = useCallback(() => {
    if (operation === captureOperationLifetime() && isHouseholdActionOnline()) {
      void refetch({ cancelRefetch: false });
    }
  }, [operation, refetch]);
  return { ...query, isSuccess, data: isSuccess ? query.data : undefined, getConfirmedDefault, retryDefault };
}

export class UnconfirmedPresetWrite extends Error {}

function confirmPreset(
  response: PresetReply<FilterPreset>, input: UpdateFilterPresetInput,
  operation: OperationLifetime | null, context?: string, id?: string,
) {
  const row = response?.data;
  if (response?.success !== true || !isPreset(row) || !visibleInScope(row, operation, context, true)
    || (id !== undefined && row.id !== id)
    || (input.name !== undefined && row.name !== input.name)
    || (input.isDefault !== undefined && row.isDefault !== input.isDefault)
    || (input.isShared !== undefined && row.isShared !== input.isShared)
    || (input.filters !== undefined && replaceEqualDeep(row.filters, input.filters) !== row.filters)) {
    throw new UnconfirmedPresetWrite();
  }
  return response;
}

type SendPresetRequest = <T>(path: string, options: RequestInit) => Promise<T>;

function usePresetMutation<T, V extends PresetWriteCheck>(
  execute: (input: V, send: SendPresetRequest, operation: OperationLifetime | null) => Promise<T>,
  onConfirmed: (data: T) => void,
) {
  const queryClient = useQueryClient();
  return useHouseholdActionMutation<T, V, OperationLifetime | null>({
    meta: { suppressErrorToast: true },
    onMutate: () => captureOperationLifetime(),
    mutationFn: async (input, admission) => {
      const operation = captureOperationLifetime();
      let writeOutstanding = false;
      const beforeSend = () => {
        admission.assertBeforeSend();
        if (input.verifyCurrent && !input.verifyCurrent()) {
          throw new Error("Review the current presets before trying again.");
        }
      };
      beforeSend();
      const send: SendPresetRequest = <R,>(path: string, options: RequestInit) =>
        apiCall<R>(path, options, true, false, operation, phase => {
          if (phase === "refused") writeOutstanding = false;
          beforeSend();
          writeOutstanding = phase === "send";
        });
      try {
        return await execute(input, send, operation);
      } catch (error) {
        const status = (error as ApiError | null | undefined)?.status;
        const unconfirmed = status === undefined || status === 408 || status >= 500;
        if (writeOutstanding && unconfirmed && !(error instanceof StaleOperationError)) {
          throw new UnconfirmedPresetWrite();
        }
        throw error;
      }
    },
    onSuccess: (data, _input, operation) => {
      if (operation !== captureOperationLifetime()) return;
      void queryClient.invalidateQueries({ queryKey: filterPresetKeys.list() });
      onConfirmed(data);
    },
    onError: (error, _input, operation) => {
      if (operation === captureOperationLifetime() && error instanceof UnconfirmedPresetWrite) {
        void queryClient.invalidateQueries({ queryKey: filterPresetKeys.all });
      }
    },
  });
}

export function useCreateFilterPreset() {
  const queryClient = useQueryClient();
  return usePresetMutation<PresetReply<FilterPreset>, CreateFilterPresetInput & PresetWriteCheck>(
    async ({ verifyCurrent: _verify, ...input }, send, operation) => {
      const body = JSON.stringify(input);
      const response = await send<PresetReply<FilterPreset>>("/filter-presets", { method: "POST", body });
      const changes = { isDefault: false, isShared: false, ...JSON.parse(body) as CreateFilterPresetInput };
      return confirmPreset(response, changes, operation, input.context);
    },
    ({ data }) => {
      if (data.isDefault) void queryClient.invalidateQueries({ queryKey: filterPresetKeys.default(data.context) });
    },
  );
}

export function useUpdateFilterPreset() {
  const queryClient = useQueryClient();
  type Input = UpdateFilterPresetInput & { id: string } & PresetWriteCheck;
  return usePresetMutation<PresetReply<FilterPreset>, Input>(
    async ({ id, verifyCurrent: _verify, ...input }, send, operation) => {
      const body = JSON.stringify(input);
      const path = `/filter-presets/${encodeURIComponent(id)}`;
      const response = await send<PresetReply<FilterPreset>>(path, { method: "PATCH", body });
      return confirmPreset(response, JSON.parse(body), operation, undefined, id);
    },
    ({ data }) => {
      void queryClient.invalidateQueries({ queryKey: filterPresetKeys.detail(data.id) });
      void queryClient.invalidateQueries({ queryKey: filterPresetKeys.default(data.context) });
    },
  );
}

export function useDeleteFilterPreset() {
  const queryClient = useQueryClient();
  type Target = { id: string; context: string };
  return usePresetMutation<Target, Target & PresetWriteCheck>(
    async ({ id, context }, send) => {
      const result = await send<unknown>(`/filter-presets/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (result !== undefined) throw new UnconfirmedPresetWrite();
      return { id, context };
    },
    ({ id, context }) => {
      queryClient.removeQueries({ queryKey: filterPresetKeys.detail(id) });
      void queryClient.invalidateQueries({ queryKey: filterPresetKeys.default(context) });
    },
  );
}
