import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { transactionsApi, type ListTransactionsParams, type Transaction, type TransactionSummary } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient, retireDataClient } from "@/lib/queryClient";
import { transactionKeys, useInfiniteTransactions, useReviewTransaction, useTransactionSummary } from "../useTransactions";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

const date = "2026-02-13";
const startDate = "2026-02-01";
const endDate = "2026-02-28";
const beforeVersion = "2026-02-13T10:00:00.000Z";
const acceptedVersion = "2026-02-13T12:00:00.000Z";
const expense = { amount: "20.00", currency: "USD" };
const zero = { amount: "0.00", currency: "USD" };
const original: Transaction = {
  id: "00000000-0000-4000-8000-000000000001",
  accountId: "00000000-0000-4000-8000-000000000002",
  householdId: "00000000-0000-4000-8000-000000000003",
  name: "Synthetic review",
  type: "expense",
  amount: expense,
  date,
  currency: "USD",
  ownerUserId: null,
  isPending: false,
  isRecurring: false,
  isPrivate: false,
  isExcludedFromBudget: false,
  isExcludedFromReports: false,
  createdAt: beforeVersion,
  updatedAt: beforeVersion,
};

function useScope(reviewed: "reviewed" | "unreviewed") {
  const filters = { accountId: original.accountId, reviewed } as const;
  return {
    summary: useTransactionSummary(startDate, endDate, filters),
    list: useInfiniteTransactions({ startDate, endDate, ...filters }),
  };
}

function view(summary: TransactionSummary | undefined, ids: readonly string[] | undefined) {
  return { count: summary?.transactionCount, expenses: summary?.totalExpenses, first: summary?.firstTransactionDate, ids };
}

it("moves an accepted transaction between mounted reviewed and unreviewed scopes", async () => {
  let stored = original;
  const accepted: Transaction = { ...original, reviewedAt: acceptedVersion, updatedAt: acceptedVersion };
  const matches = (params?: ListTransactionsParams) =>
    params?.accountId === stored.accountId && params.startDate === startDate &&
    params.endDate === endDate && params.reviewed === (stored.reviewedAt ? "reviewed" : "unreviewed");
  const review = vi.spyOn(transactionsApi, "review").mockImplementation(async (id, reviewed) => {
    expect({ id, reviewed }).toEqual({ id: original.id, reviewed: true });
    stored = accepted;
    return stored;
  });
  const summary = vi.spyOn(transactionsApi, "getSummary").mockImplementation(async params => {
    const exists = matches(params);
    return {
      totalIncome: zero, totalExpenses: exists ? expense : zero,
      netFlow: exists ? { amount: "-20.00", currency: "USD" } : zero,
      largestIncome: zero, largestExpense: exists ? expense : zero,
      transactionCount: Number(exists), firstTransactionDate: exists ? date : null,
      lastTransactionDate: exists ? date : null,
    };
  });
  const list = vi.spyOn(transactionsApi, "list").mockImplementation(async params => {
    const rows = matches(params) ? [stored] : [];
    return {
      transactions: rows,
      pagination: {
        limit: 50, offset: 0, count: rows.length, total: rows.length, totalCount: rows.length,
        page: 0, pageSize: rows.length, hasNext: false, hasPrev: false,
      },
    };
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const empty = { count: 0, expenses: zero, first: null, ids: [] };
  const populated = { count: 1, expenses: expense, first: date, ids: [original.id] };
  try {
    const { result } = renderHook(() => ({
      reviewed: useScope("reviewed"), unreviewed: useScope("unreviewed"), edit: useReviewTransaction(),
    }), { wrapper });
    const snapshot = () => {
      const inspect = (scope: ReturnType<typeof useScope>) =>
        view(scope.summary.data, scope.list.data?.pages.flatMap(page => page.transactions.map(row => row.id)));
      return { reviewed: inspect(result.current.reviewed), unreviewed: inspect(result.current.unreviewed) };
    };
    await waitFor(() => expect(snapshot()).toEqual({ reviewed: empty, unreviewed: populated }));
    await act(async () => {
      expect(await result.current.edit.mutateAsync({ id: original.id, reviewed: true })).toEqual(accepted);
    });
    expect(review).toHaveBeenCalledExactlyOnceWith(original.id, true);

    const expected = { reviewed: populated, unreviewed: empty };
    try {
      await waitFor(() => expect(snapshot(), "automatic refresh after accepted review").toEqual(expected));
    } catch (automaticRefreshFailure) {
      await act(async () => {
        const { reviewed, unreviewed } = result.current;
        await Promise.all([reviewed.summary.refetch(), reviewed.list.refetch(), unreviewed.summary.refetch(), unreviewed.list.refetch()]);
      });
      await waitFor(() => expect(snapshot(), "directed reads after accepted review").toEqual(expected));
      throw automaticRefreshFailure;
    }
  } finally {
    cleanup();
    client.clear();
    review.mockRestore();
    summary.mockRestore();
    list.mockRestore();
  }
});

it("keeps an accepted review from updating a retired client after query cancellation", async () => {
  const operation = createOperationLifetime({ subject: "reviewer", household: original.householdId });
  const replacement = createOperationLifetime({ subject: "other-reviewer", household: original.householdId });
  activateOperationLifetime(operation);

  const client = createDataQueryClient(undefined, operation);
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const accepted = { ...original, reviewedAt: acceptedVersion, updatedAt: acceptedVersion };
  const review = vi.spyOn(transactionsApi, "review").mockResolvedValue(accepted);
  const cancellationStarted = Promise.withResolvers<void>();
  const releaseCancellation = Promise.withResolvers<void>();
  const cancel = vi.spyOn(client, "cancelQueries").mockImplementationOnce(() => {
    cancellationStarted.resolve();
    return releaseCancellation.promise;
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const seed = vi.spyOn(client, "setQueryData");
  toast.mockClear();

  try {
    const { result } = renderHook(() => useReviewTransaction(), { wrapper });
    const mutation = await act(async () => {
      const finished = result.current.mutateAsync({ id: original.id, reviewed: true });
      await Promise.race([cancellationStarted.promise, finished]);
      return { finished };
    });
    expect(review).toHaveBeenCalledExactlyOnceWith(original.id, true);
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ queryKey: transactionKeys.all });

    await act(async () => {
      retireOperationLifetime(operation);
      retireDataClient(client);
      activateOperationLifetime(replacement);
      releaseCancellation.resolve();
      expect(await mutation.finished).toEqual(accepted);
    });

    expect(seed).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(client.getQueryData(transactionKeys.detail(original.id))).toBeUndefined();
    expect(toast).not.toHaveBeenCalled();
  } finally {
    releaseCancellation.resolve();
    cleanup();
    retireOperationLifetime(operation);
    retireOperationLifetime(replacement);
    retireDataClient(client);
    review.mockRestore();
    cancel.mockRestore();
    invalidate.mockRestore();
    seed.mockRestore();
  }
});
