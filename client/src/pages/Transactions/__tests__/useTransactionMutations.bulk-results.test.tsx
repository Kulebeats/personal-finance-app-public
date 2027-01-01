/**
 * @vitest-environment jsdom
 *
 * Bulk review, categorize and tag on the Transactions page: the message says
 * how many rows really changed, every figure they feed is read again, and a
 * selection over the server's 100-row limit goes out in batches.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tagKeys, useTransactionTags } from "@/hooks/useTags";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { useTransactionBulkMutations } from "../useTransactionMutations";

const { apiCall, readEditorTags } = vi.hoisted(() => ({ apiCall: vi.fn(), readEditorTags: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/api", () => ({
  transactionsApi: {
    bulkReview: (ids: string[]) => apiCall("review", ids),
    bulkUpdateCategory: (ids: string[], categoryId: string) => apiCall("categorize", ids, categoryId),
    bulkAddTags: (ids: string[], tagIds: string[]) => apiCall("tag", ids, tagIds),
    bulkDelete: (ids: string[]) => apiCall("delete", ids),
  },
  tagsApi: { getTransactionTags: readEditorTags },
}));

const ids = ["a", "b", "c"];
type Mutations = ReturnType<typeof useTransactionBulkMutations>;
const ACTIONS = [
  { name: "review", done: "marked as reviewed", failed: "Failed to mark transactions as reviewed",
    run: (all: Mutations) => all.bulkReviewMutation.mutateAsync(ids) },
  { name: "categorize", done: "categorized", failed: "Failed to update categories",
    run: (all: Mutations) => all.bulkCategorizeMutation.mutateAsync({ ids, categoryId: "food" }) },
  { name: "tag", done: "tagged", failed: "Failed to add tags",
    run: (all: Mutations) => all.bulkTagMutation.mutateAsync({ ids, tagIds: ["t"] }) },
];

function arrange(queryClient = new QueryClient()) {
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  const clearSelection = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useTransactionBulkMutations(clearSelection, vi.fn()), { wrapper });
  return { result, clearSelection, keys: () => invalidated.mock.calls.map(([filters]) => filters?.queryKey?.[0]) };
}

beforeEach(() => {
  vi.clearAllMocks();
  readEditorTags.mockReset();
});
afterEach(() => retireOperationLifetime());

it("reads each transaction's own tags again after bulk tagging, which its edit form would otherwise overwrite", async () => {
  apiCall.mockResolvedValue({ successCount: 3, totalCount: 3 });
  const { result, keys } = arrange();
  await act(async () => { await result.current.bulkTagMutation.mutateAsync({ ids, tagIds: ["t"] }); });
  await waitFor(() => expect(keys()).toContain("tags"));
});

it.each(["confirmed", "lost"] as const)("replaces a cold tag editor read after a %s bulk-tag reply", async reply => {
  const existingTags = [{ id: "existing", name: "Existing tag" }];
  const updatedTags = [...existingTags, { id: "t", name: "Bulk-added tag" }];
  const pendingEditor = Promise.withResolvers<typeof existingTags>();
  readEditorTags.mockReturnValueOnce(pendingEditor.promise).mockResolvedValue(updatedTags);
  if (reply === "confirmed") apiCall.mockResolvedValue({ successCount: ids.length, totalCount: ids.length });
  else apiCall.mockRejectedValue(new TypeError("Bulk-tag acknowledgement lost"));

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(tagKeys.list(), existingTags);
  const clearSelection = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => ({
    editor: useTransactionTags(ids[0]),
    bulkTag: useTransactionBulkMutations(clearSelection, vi.fn()).bulkTagMutation,
  }), { wrapper });
  await waitFor(() => expect(readEditorTags).toHaveBeenCalledExactlyOnceWith(ids[0]));
  expect(queryClient.getQueryState(tagKeys.transactionTags(ids[0]))).toMatchObject({
    status: "pending", fetchStatus: "fetching", data: undefined,
  });

  await act(async () => {
    const save = result.current.bulkTag.mutateAsync({ ids, tagIds: ["t"] });
    if (reply === "lost") await expect(save).rejects.toThrow("Bulk-tag acknowledgement lost");
    else await save;
  });
  await waitFor(() => expect(result.current.editor.data).toEqual(updatedTags));
  expect(queryClient.getQueryState(tagKeys.list())?.isInvalidated).toBe(true);

  await act(async () => {
    pendingEditor.resolve(existingTags);
    await pendingEditor.promise;
  });
  expect(result.current.editor.data).toEqual(updatedTags);
  expect(readEditorTags.mock.calls).toEqual([[ids[0]], [ids[0]]]);
  expect(apiCall).toHaveBeenCalledExactlyOnceWith("tag", ids, ["t"]);
  expect(clearSelection).toHaveBeenCalledTimes(reply === "confirmed" ? 1 : 0);
});

it("does not invalidate tag data after the bulk-tag lifetime retires during cancellation", async () => {
  activateOperationLifetime(createOperationLifetime({ subject: "previous" }));
  apiCall.mockResolvedValue({ successCount: ids.length, totalCount: ids.length });
  const queryClient = new QueryClient();
  const held = Promise.withResolvers<void>();
  const cancelQueries = queryClient.cancelQueries.bind(queryClient);
  const cancel = vi.spyOn(queryClient, "cancelQueries").mockImplementation((filters, options) =>
    filters?.queryKey?.[0] === "tags" ? held.promise : cancelQueries(filters, options));
  const { result, keys } = arrange(queryClient);

  await act(async () => { await result.current.bulkTagMutation.mutateAsync({ ids, tagIds: ["t"] }); });
  await waitFor(() => expect(cancel).toHaveBeenCalledWith({ queryKey: ["tags", "transaction"] }));
  expect(keys()).not.toContain("tags");
  activateOperationLifetime(createOperationLifetime({ subject: "current" }));
  await act(async () => {
    held.resolve();
    await held.promise;
  });
  expect(keys()).not.toContain("tags");
});

describe.each(ACTIONS)("bulk $name", ({ done, failed, run }) => {
  it.each([
    { successCount: 3, kind: "success", message: `3 transactions ${done}`, clears: 1 },
    { successCount: 1, kind: "warning", message: `1 of 3 transactions ${done}. Check the others and try again.`, clears: 1 },
    { successCount: 0, kind: "error", message: failed, clears: 0 },
  ] as const)("says what happened when $successCount of 3 change", async ({ successCount, kind, message, clears }) => {
    apiCall.mockResolvedValue({ successCount, totalCount: 3 });
    const { result, clearSelection, keys } = arrange();
    await act(async () => { await run(result.current); });

    expect(toast[kind]).toHaveBeenCalledExactlyOnceWith(message);
    expect(clearSelection).toHaveBeenCalledTimes(clears);
    await waitFor(() => expect(keys()).toEqual(expect.arrayContaining(["transactions", "budgets", "categories", "reports"])));
  });

  it("reads everything again after a failed request, and keeps the selection", async () => {
    apiCall.mockRejectedValue(new Error("offline"));
    const { result, clearSelection, keys } = arrange();
    await act(async () => { await run(result.current).catch(() => undefined); });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(failed);
    expect(clearSelection).not.toHaveBeenCalled();
    await waitFor(() => expect(keys()).toEqual(expect.arrayContaining(["transactions", "budgets"])));
  });
});
