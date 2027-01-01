/**
 * R05.2 named household saved views: list for every member, owner/admin writes.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  createSavedViewSchema, updateSavedViewSchema, type CreateSavedViewInput, type SavedViewResponse, type UpdateSavedViewInput,
} from "@shared/saved-views";
import { HouseholdActionOfflineError, useHouseholdActionMutation } from "@/hooks/household-action-online";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { apiRequest } from "@/lib/queryClient";

const savedViewsEndpoint = "/settings/saved-views";
export const SAVED_VIEWS_PATH = `/api${savedViewsEndpoint}`;
export const savedViewsKey = ["saved-views"] as const;
const savedViewsRead = { queryKey: savedViewsKey, exact: true };

const savedViewResponseSchema = createSavedViewSchema.extend({
  id: z.string().uuid(),
  restricted: z.boolean(),
  createdBy: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  version: z.number().int().positive(),
}).strip().refine((view) => !view.restricted || view.filter.accountId === undefined);

const savedViewsListSchema = z.object({
  success: z.literal(true),
  data: z.array(savedViewResponseSchema).refine((views) =>
    new Set(views.map(({ id }) => id.toLowerCase())).size === views.length),
});

const savedViewWriteSchema = z.object({ success: z.literal(true), data: savedViewResponseSchema });

export function useSavedViews() {
  return useQuery({
    queryKey: savedViewsKey,
    queryFn: async () => {
      const response = await apiRequest("GET", SAVED_VIEWS_PATH);
      const result = savedViewsListSchema.safeParse(await response.json());
      if (!result.success) throw new Error("Shared views could not be loaded.");
      return result.data.data;
    },
  });
}

export type SaveSavedViewInput =
  | { mode: "create"; input: CreateSavedViewInput }
  | { mode: "update"; id: string; input: UpdateSavedViewInput };

function matchesSubmittedFields({ name, filter }: Pick<UpdateSavedViewInput, "name" | "filter">, view: SavedViewResponse) {
  if (name !== undefined && name !== view.name) return false;
  if (filter === undefined) return true;
  const { accountId, ...visibleFilter } = filter;
  // The server may withhold a named account. Other submitted conditions must still match.
  if (view.restricted && accountId === undefined) return false;
  // Both filters are parsed through the shared schema, which puts the keys in the same order.
  return JSON.stringify(view.filter) === JSON.stringify(view.restricted ? visibleFilter : filter);
}

function useSavedViewsReadback() {
  const queryClient = useQueryClient();
  return async (error: Error | null, operation: OperationLifetime | null | undefined) => {
    const isCurrent = () => operation === captureOperationLifetime() && operation?.active !== false;
    if (!isCurrent() || error instanceof HouseholdActionOfflineError) return;
    // A cold list fetch may otherwise be reused when invalidation asks for a refetch.
    await queryClient.cancelQueries(savedViewsRead);
    if (isCurrent()) await queryClient.invalidateQueries(savedViewsRead);
  };
}

export function useSaveSavedView() {
  const readback = useSavedViewsReadback();
  return useHouseholdActionMutation<SavedViewResponse, SaveSavedViewInput, OperationLifetime | null>({
    onMutate: captureOperationLifetime,
    mutationFn: async (request, admission) => {
      const update = request.mode === "update";
      const endpoint = update ? `${savedViewsEndpoint}/${request.id}` : savedViewsEndpoint;
      const expectedId = update ? request.id.toLowerCase() : undefined;
      const expectedVersion = update ? request.input.version + 1 : 1;
      const submitted = update ? updateSavedViewSchema.safeParse(request.input) : createSavedViewSchema.safeParse(request.input);
      const response = await admission.send<unknown>(endpoint, {
        method: update ? "PUT" : "POST",
        body: JSON.stringify(request.input),
      });
      const parsed = savedViewWriteSchema.safeParse(response);
      const view = parsed.success ? parsed.data.data : undefined;
      if (!view || !submitted.success || view.version !== expectedVersion ||
        (expectedId !== undefined && view.id.toLowerCase() !== expectedId) || !matchesSubmittedFields(submitted.data, view)) {
        throw new Error("The shared view save could not be confirmed.");
      }
      return view;
    },
    onSettled: (_data, error, _request, operation) => readback(error, operation),
  });
}

export function useDeleteSavedView() {
  const readback = useSavedViewsReadback();
  return useHouseholdActionMutation<void, Pick<SavedViewResponse, "id" | "version">, OperationLifetime | null>({
    onMutate: captureOperationLifetime,
    mutationFn: async ({ id, version }, admission) => {
      const response = await admission.send<unknown>(`${savedViewsEndpoint}/${id}?version=${version}`, { method: "DELETE" });
      if (response !== undefined) throw new Error("The shared view deletion could not be confirmed.");
    },
    onSettled: (_data, error, _view, operation) => readback(error, operation),
  });
}
