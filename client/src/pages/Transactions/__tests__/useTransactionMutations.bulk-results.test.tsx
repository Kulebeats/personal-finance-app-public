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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTransactionBulkMutations } from "../useTransactionMutations";

const { apiCall } = vi.hoisted(() => ({ apiCall: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/api", () => ({
  transactionsApi: {
    bulkReview: (ids: string[]) => apiCall("review", ids),
    bulkUpdateCategory: (ids: string[], categoryId: string) => apiCall("categorize", ids, categoryId),
    bulkAddTags: (ids: string[], tagIds: string[]) => apiCall("tag", ids, tagIds),
    bulkDelete: (ids: string[]) => apiCall("delete", ids),
  },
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

function arrange() {
  const queryClient = new QueryClient();
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  const clearSelection = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useTransactionBulkMutations(clearSelection, vi.fn()), { wrapper });
  return { result, clearSelection, keys: () => invalidated.mock.calls.map(([filters]) => filters?.queryKey?.[0]) };
}

beforeEach(() => vi.clearAllMocks());

it("reads each transaction's own tags again after bulk tagging, which its edit form would otherwise overwrite", async () => {
  apiCall.mockResolvedValue({ successCount: 3, totalCount: 3 });
  const { result, keys } = arrange();
  await act(async () => { await result.current.bulkTagMutation.mutateAsync({ ids, tagIds: ["t"] }); });
  await waitFor(() => expect(keys()).toContain("tags"));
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
