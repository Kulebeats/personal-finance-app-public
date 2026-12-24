/**
 * Reports cache invalidation on bulk transaction mutations (audit v2 finding B2).
 *
 * Reports use staleTime: Infinity globally (client/src/lib/queryClient.ts), so bulk
 * review/delete/categorize/tag actions on the Transactions page must explicitly
 * invalidate the reports query-key namespace or Reports pages show stale numbers
 * after a bulk edit.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { toast } from "sonner";
import { createDataQueryClient } from "@/lib/queryClient";
import { useTransactionSelection } from "@/features/transactions/hooks/useTransactionSelection";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const { mockTransactionsApi } = vi.hoisted(() => ({
  mockTransactionsApi: {
    bulkReview: vi.fn(),
    bulkDelete: vi.fn(),
    bulkUpdateCategory: vi.fn(),
    bulkAddTags: vi.fn(),
  },
}));

vi.mock("@/lib/api", () => ({
  transactionsApi: mockTransactionsApi,
}));

import { useTransactionBulkMutations } from "../useTransactionMutations";

/** Minimal shape of the invalidateQueries spy this file needs. */
type InvalidateQueriesSpy = {
  mock: { calls: Array<[{ queryKey?: unknown[] } | undefined, ...unknown[]]> };
};

function createSpiedWrapper(client?: QueryClient) {
  const queryClient = client ?? new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  const invalidateSpy = vi.spyOn(
    queryClient,
    "invalidateQueries",
  ) as unknown as InvalidateQueriesSpy;

  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  }

  return { Wrapper, invalidateSpy };
}

function invalidatedReports(invalidateSpy: InvalidateQueriesSpy): boolean {
  return invalidateSpy.mock.calls.some(([arg]) => {
    const queryKey = arg?.queryKey;
    return Array.isArray(queryKey) && queryKey[0] === "reports";
  });
}

const unconfirmedDelete = "Could not verify the result of the deletion requests";
const ordinaryBatch = ["txn-1", "txn-2"];

describe("useTransactionBulkMutations reports cache invalidation (audit v2 B2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("invalidates reports caches after bulk review", async () => {
    mockTransactionsApi.bulkReview.mockResolvedValue({ successCount: 2 });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const { result } = renderHook(
      () => useTransactionBulkMutations(vi.fn(), vi.fn()),
      { wrapper: Wrapper },
    );

    await result.current.bulkReviewMutation.mutateAsync(["txn-1", "txn-2"]);

    await waitFor(() => expect(invalidatedReports(invalidateSpy)).toBe(true));
  });

  it.each([
    {
      name: "full confirmation",
      ids: ordinaryBatch,
      response: { successCount: 2, totalCount: 2 },
      kind: "success",
      message: "2 of 2 deletion requests confirmed",
    },
    {
      name: "one confirmed request when both transfer legs were selected",
      ids: ["transfer-debit", "transfer-credit"],
      response: { successCount: 1, totalCount: 2 },
      kind: "warning",
      message: "1 of 2 deletion requests confirmed",
    },
    {
      name: "zero confirmed requests after a post-commit cache failure",
      ids: ["deleted-before-cache-failure"],
      response: { successCount: 0, totalCount: 1 },
      kind: "error",
      message: "0 of 1 deletion request confirmed",
    },
    { name: "missing result", ids: ordinaryBatch, response: undefined, kind: "error", message: unconfirmedDelete },
    { name: "missing count", ids: ordinaryBatch, response: { successCount: 2 }, kind: "error", message: unconfirmedDelete },
    { name: "wrong batch size", ids: ordinaryBatch, response: { successCount: 1, totalCount: 1 }, kind: "error", message: unconfirmedDelete },
    { name: "impossible count", ids: ordinaryBatch, response: { successCount: 3, totalCount: 2 }, kind: "error", message: unconfirmedDelete },
    { name: "fractional count", ids: ordinaryBatch, response: { successCount: 1.5, totalCount: 2 }, kind: "error", message: unconfirmedDelete },
  ] as const)("reports $name and refreshes after bulk delete", async ({ ids, response, kind, message }) => {
    mockTransactionsApi.bulkDelete.mockResolvedValue(response);
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const clearSelection = vi.fn();
    const clearSelectionIfCurrent = vi.fn();
    const { result } = renderHook(
      () => useTransactionBulkMutations(clearSelection, clearSelectionIfCurrent),
      { wrapper: Wrapper },
    );
    const submittedSelection = new Set(ids);

    await result.current.bulkDeleteMutation.mutateAsync(submittedSelection);

    expect(mockTransactionsApi.bulkDelete).toHaveBeenCalledExactlyOnceWith(ids);
    expect(toast[kind]).toHaveBeenCalledExactlyOnceWith(message);
    for (const other of ["success", "warning", "error"] as const) {
      if (other !== kind) expect(toast[other]).not.toHaveBeenCalled();
    }
    await waitFor(() => {
      expect(invalidateSpy.mock.calls).toContainEqual([{ queryKey: ["transactions"] }]);
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
    expect(clearSelectionIfCurrent).toHaveBeenCalledExactlyOnceWith(submittedSelection);
    expect(clearSelection).not.toHaveBeenCalled();
  });

  it("refreshes and reports an unknown outcome after a rejected delete without replaying it", async () => {
    const queryClient = createDataQueryClient();
    queryClient.setDefaultOptions({ mutations: { retry: 1, retryDelay: 0 } });
    const { Wrapper, invalidateSpy } = createSpiedWrapper(queryClient);
    const rawError = new Error("raw provider detail");
    mockTransactionsApi.bulkDelete.mockRejectedValue(rawError);
    const clearSelection = vi.fn();
    const clearSelectionIfCurrent = vi.fn();
    const { result } = renderHook(
      () => useTransactionBulkMutations(clearSelection, clearSelectionIfCurrent),
      { wrapper: Wrapper },
    );
    const submittedSelection = new Set(["txn-1"]);

    await expect(result.current.bulkDeleteMutation.mutateAsync(submittedSelection)).rejects.toBe(rawError);

    expect(mockTransactionsApi.bulkDelete).toHaveBeenCalledExactlyOnceWith(["txn-1"]);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(unconfirmedDelete);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(invalidateSpy.mock.calls).toContainEqual([{ queryKey: ["transactions"] }]);
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
    expect(clearSelectionIfCurrent).toHaveBeenCalledExactlyOnceWith(submittedSelection);
    expect(clearSelection).not.toHaveBeenCalled();
  });

  it.each(["unchanged", "replaced", "reselected"] as const)("settles a delete with a %s selection", async (change) => {
    const { Wrapper } = createSpiedWrapper();
    let finishDelete!: (response: { successCount: number; totalCount: number }) => void;
    mockTransactionsApi.bulkDelete.mockReturnValue(new Promise((resolve) => { finishDelete = resolve; }));
    const { result } = renderHook(() => {
      const selection = useTransactionSelection([]);
      const { bulkDeleteMutation } = useTransactionBulkMutations(selection.clearSelection, selection.clearSelectionIfCurrent);
      return { selection, bulkDeleteMutation };
    }, { wrapper: Wrapper });

    act(() => result.current.selection.toggleSelection("original"));
    const submittedSelection = result.current.selection.selectedIds;
    act(() => result.current.bulkDeleteMutation.mutate(submittedSelection));
    await waitFor(() => expect(mockTransactionsApi.bulkDelete).toHaveBeenCalledExactlyOnceWith(["original"]));
    if (change !== "unchanged") {
      act(() => {
        result.current.selection.clearSelection();
        result.current.selection.toggleSelection(change === "reselected" ? "original" : "newer");
      });
    }
    const currentSelection = result.current.selection.selectedIds;

    await act(async () => finishDelete({ successCount: 1, totalCount: 1 }));
    await waitFor(() => expect(result.current.bulkDeleteMutation.isSuccess).toBe(true));

    if (change === "unchanged") {
      expect(result.current.selection.selectedCount).toBe(0);
    } else {
      expect(currentSelection).not.toBe(submittedSelection);
      expect(result.current.selection.selectedIds).toBe(currentSelection);
    }
  });

  it("invalidates reports caches after bulk categorize", async () => {
    mockTransactionsApi.bulkUpdateCategory.mockResolvedValue({ successCount: 2 });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const { result } = renderHook(
      () => useTransactionBulkMutations(vi.fn(), vi.fn()),
      { wrapper: Wrapper },
    );

    await result.current.bulkCategorizeMutation.mutateAsync({
      ids: ["txn-1"],
      categoryId: "cat-1",
    });

    await waitFor(() => expect(invalidatedReports(invalidateSpy)).toBe(true));
  });

  it("invalidates reports caches after bulk tag", async () => {
    mockTransactionsApi.bulkAddTags.mockResolvedValue({ successCount: 2 });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const { result } = renderHook(
      () => useTransactionBulkMutations(vi.fn(), vi.fn()),
      { wrapper: Wrapper },
    );

    await result.current.bulkTagMutation.mutateAsync({
      ids: ["txn-1"],
      tagIds: ["tag-1"],
    });

    await waitFor(() => expect(invalidatedReports(invalidateSpy)).toBe(true));
  });
});
