/**
 * Reports cache invalidation on bulk transaction mutations (audit v2 finding B2).
 *
 * Reports use staleTime: Infinity globally (client/src/lib/queryClient.ts), so bulk
 * review/delete/categorize/tag actions on the Transactions page must explicitly
 * invalidate the reports query-key namespace or Reports pages show stale numbers
 * after a bulk edit.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { toast } from "sonner";
import { createDataQueryClient } from "@/lib/queryClient";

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

const unconfirmedDelete = "Could not confirm which transactions were deleted";

describe("useTransactionBulkMutations reports cache invalidation (audit v2 B2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("invalidates reports caches after bulk review", async () => {
    mockTransactionsApi.bulkReview.mockResolvedValue({ successCount: 2 });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const { result } = renderHook(
      () => useTransactionBulkMutations(vi.fn()),
      { wrapper: Wrapper },
    );

    await result.current.bulkReviewMutation.mutateAsync(["txn-1", "txn-2"]);

    await waitFor(() => expect(invalidatedReports(invalidateSpy)).toBe(true));
  });

  it.each([
    { name: "full success", response: { successCount: 2, totalCount: 2 }, kind: "success", message: "2 transactions deleted" },
    { name: "partial success", response: { successCount: 1, totalCount: 2 }, kind: "warning", message: "Deleted 1 of 2 transactions" },
    { name: "all failed", response: { successCount: 0, totalCount: 2 }, kind: "error", message: "No transactions were deleted" },
    { name: "missing result", response: undefined, kind: "error", message: unconfirmedDelete },
    { name: "missing count", response: { successCount: 2 }, kind: "error", message: unconfirmedDelete },
    { name: "wrong batch size", response: { successCount: 1, totalCount: 1 }, kind: "error", message: unconfirmedDelete },
    { name: "impossible count", response: { successCount: 3, totalCount: 2 }, kind: "error", message: unconfirmedDelete },
    { name: "fractional count", response: { successCount: 1.5, totalCount: 2 }, kind: "error", message: unconfirmedDelete },
  ] as const)("reports $name and refreshes after bulk delete", async ({ response, kind, message }) => {
    mockTransactionsApi.bulkDelete.mockResolvedValue(response);
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const clearSelection = vi.fn();
    const { result } = renderHook(() => useTransactionBulkMutations(clearSelection), { wrapper: Wrapper });
    const ids = ["txn-1", "txn-2"];

    await result.current.bulkDeleteMutation.mutateAsync(ids);

    expect(mockTransactionsApi.bulkDelete).toHaveBeenCalledExactlyOnceWith(ids);
    expect(toast[kind]).toHaveBeenCalledExactlyOnceWith(message);
    for (const other of ["success", "warning", "error"] as const) {
      if (other !== kind) expect(toast[other]).not.toHaveBeenCalled();
    }
    expect(invalidateSpy.mock.calls).toContainEqual([{ queryKey: ["transactions"] }]);
    expect(invalidatedReports(invalidateSpy)).toBe(true);
    expect(clearSelection).toHaveBeenCalledOnce();
  });

  it("refreshes and reports an unknown outcome after a rejected delete without replaying it", async () => {
    const queryClient = createDataQueryClient();
    queryClient.setDefaultOptions({ mutations: { retry: 1, retryDelay: 0 } });
    const { Wrapper, invalidateSpy } = createSpiedWrapper(queryClient);
    const rawError = new Error("raw provider detail");
    mockTransactionsApi.bulkDelete.mockRejectedValue(rawError);
    const clearSelection = vi.fn();
    const { result } = renderHook(() => useTransactionBulkMutations(clearSelection), { wrapper: Wrapper });

    await expect(result.current.bulkDeleteMutation.mutateAsync(["txn-1"])).rejects.toBe(rawError);

    expect(mockTransactionsApi.bulkDelete).toHaveBeenCalledExactlyOnceWith(["txn-1"]);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(unconfirmedDelete);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(invalidateSpy.mock.calls).toContainEqual([{ queryKey: ["transactions"] }]);
    expect(invalidatedReports(invalidateSpy)).toBe(true);
    expect(clearSelection).toHaveBeenCalledOnce();
  });

  it("invalidates reports caches after bulk categorize", async () => {
    mockTransactionsApi.bulkUpdateCategory.mockResolvedValue({ successCount: 2 });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();
    const { result } = renderHook(
      () => useTransactionBulkMutations(vi.fn()),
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
      () => useTransactionBulkMutations(vi.fn()),
      { wrapper: Wrapper },
    );

    await result.current.bulkTagMutation.mutateAsync({
      ids: ["txn-1"],
      tagIds: ["tag-1"],
    });

    await waitFor(() => expect(invalidatedReports(invalidateSpy)).toBe(true));
  });
});
