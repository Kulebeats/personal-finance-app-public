/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { transactionsApi, type Transaction, type TransactionSummary } from "@/lib/api";
import { useInfiniteTransactions, useTransactionSummary, useUpdateTransaction } from "../useTransactions";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const dollars = (amount: string) => ({ amount, currency: "USD" });

function projectedIncome(amount: string): TransactionSummary {
  return {
    totalIncome: dollars(amount), totalExpenses: dollars("0.00"),
    netFlow: dollars(amount), transactionCount: 1,
  };
}

it("does not let a summary read started before the first edit restore the old income", async () => {
  const original: Transaction = {
    id: "00000000-0000-4000-8000-000000000001", householdId: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003",
    name: "Synthetic income", type: "income", date: "2026-02-13", currency: "USD", amount: dollars("20.00"),
    isPending: false, isRecurring: false, isPrivate: false,
    isExcludedFromReports: false, isExcludedFromBudget: false,
    createdAt: "2026-02-13T12:00:00.000Z", updatedAt: "2026-02-13T12:00:00.000Z",
  };
  const accepted = { ...original, amount: dollars("35.00"), updatedAt: "2026-02-13T12:01:00.000Z" };
  const keyFilters = { accountId: original.accountId };
  const dates = { startDate: "2026-02-01", endDate: "2026-02-28" };
  const payload = { amount: accepted.amount };
  const oldResponse = Promise.withResolvers<TransactionSummary>();
  const written = Promise.withResolvers<void>();
  let stored = original;
  const summary = vi.spyOn(transactionsApi, "getSummary")
    .mockImplementationOnce(() => oldResponse.promise)
    .mockImplementation(async () => projectedIncome(stored.amount.amount));
  const update = vi.spyOn(transactionsApi, "update").mockImplementation(async (id, input) => {
    expect({ id, input }).toEqual({ id: original.id, input: payload });
    stored = accepted;
    written.resolve();
    return stored;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;

  try {
    const { result } = renderHook(() => ({
      summary: useTransactionSummary(dates.startDate, dates.endDate, keyFilters), edit: useUpdateTransaction(),
    }), { wrapper });
    await waitFor(() => expect(summary).toHaveBeenCalledExactlyOnceWith({ ...dates, ...keyFilters }, expect.any(AbortSignal)));
    expect(result.current.summary.data).toBeUndefined();
    expect(result.current.summary.fetchStatus).toBe("fetching");
    const mutation = await act(async () => {
      const finished = result.current.edit.mutateAsync({ id: original.id, data: payload });
      await Promise.race([written.promise, finished]);
      return { finished };
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(stored).toEqual(accepted);

    // Deliver the first GET only after the server accepted the write. The transport
    // can still resolve its promise even when TanStack has cancelled that fetch.
    await act(async () => {
      oldResponse.resolve(projectedIncome("20.00"));
      expect(await mutation.finished).toEqual(accepted);
    });

    try {
      await waitFor(() => {
        expect(result.current.summary.data?.totalIncome, "income after the pre-edit GET resolved").toEqual(accepted.amount);
      });
    } catch (automaticRefreshFailure) {
      await act(async () => { await result.current.summary.refetch(); });
      await waitFor(() => expect(result.current.summary.data?.totalIncome).toEqual(accepted.amount));
      throw automaticRefreshFailure;
    }
  } finally {
    oldResponse.resolve(projectedIncome("20.00"));
    cleanup();
    client.clear();
    summary.mockRestore();
    update.mockRestore();
  }
});

it("completes an ordinary edit while its refreshed summary is still fetching", async () => {
  const original: Transaction = {
    id: "00000000-0000-4000-8000-000000000001", householdId: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003",
    name: "Synthetic income", type: "income", date: "2026-02-13", currency: "USD", amount: dollars("20.00"),
    isPending: false, isRecurring: false, isPrivate: false,
    isExcludedFromReports: false, isExcludedFromBudget: false,
    createdAt: "2026-02-13T12:00:00.000Z", updatedAt: "2026-02-13T12:00:00.000Z",
  };
  const accepted = { ...original, amount: dollars("35.00"), updatedAt: "2026-02-13T12:01:00.000Z" };
  const filters = { accountId: original.accountId };
  const dates = { startDate: "2026-02-01", endDate: "2026-02-28" };
  const payload = { amount: accepted.amount };
  const replacementSummary = Promise.withResolvers<TransactionSummary>();
  let stored = original;
  const summary = vi.spyOn(transactionsApi, "getSummary")
    .mockImplementationOnce(async () => projectedIncome(original.amount.amount))
    .mockImplementation(() => replacementSummary.promise);
  const list = vi.spyOn(transactionsApi, "list").mockImplementation(async () => ({
    transactions: [stored],
    pagination: {
      limit: 50, offset: 0, count: 1, totalCount: 1, total: 1,
      page: 0, pageSize: 1, hasNext: false, hasPrev: false,
    },
  }));
  const update = vi.spyOn(transactionsApi, "update").mockImplementation(async () => {
    stored = accepted;
    return stored;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;

  try {
    const { result } = renderHook(() => ({
      summary: useTransactionSummary(dates.startDate, dates.endDate, filters),
      feed: useInfiniteTransactions({ ...dates, ...filters }),
      edit: useUpdateTransaction(),
    }), { wrapper });
    await waitFor(() => {
      expect(result.current.summary.data?.totalIncome).toEqual(original.amount);
      expect(result.current.feed.data?.pages[0].transactions[0].amount).toEqual(original.amount);
    });
    expect(summary).toHaveBeenCalledExactlyOnceWith({ ...dates, ...filters }, expect.any(AbortSignal));
    expect(list).toHaveBeenCalledTimes(1);

    try {
      const mutation = await act(async () => {
        const finished = result.current.edit.mutateAsync({ id: original.id, data: payload });
        // Keep early rejections handled while the observer supplies a bounded completion check.
        void finished.catch(() => {});
        return { finished };
      });
      await waitFor(() => {
        expect(summary).toHaveBeenCalledTimes(2);
        expect(summary).toHaveBeenLastCalledWith({ ...dates, ...filters }, expect.any(AbortSignal));
        expect(result.current.summary.fetchStatus).toBe("fetching");
      });
      expect(update).toHaveBeenCalledExactlyOnceWith(original.id, payload);
      await waitFor(() => {
        expect(result.current.edit.status, "the edit must finish while the replacement summary is held").toBe("success");
        expect(result.current.feed.data?.pages[0].transactions[0].amount).toEqual(accepted.amount);
      });
      expect(await mutation.finished).toEqual(accepted);
      expect(result.current.summary.fetchStatus).toBe("fetching");
    } finally {
      await act(async () => {
        replacementSummary.resolve(projectedIncome(stored.amount.amount));
      });
    }

    await waitFor(() => expect(result.current.summary.data?.totalIncome).toEqual(accepted.amount));
    expect(summary).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
    client.clear();
    summary.mockRestore();
    list.mockRestore();
    update.mockRestore();
  }
});
