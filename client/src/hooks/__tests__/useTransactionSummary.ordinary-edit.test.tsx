/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { transactionsApi, type Transaction, type TransactionSummary } from "@/lib/api";
import { transactionKeys, useTransactionSummary, useUpdateTransaction } from "../useTransactions";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

it("refreshes the active transaction summary after an ordinary amount edit", async () => {
  const dollars = (amount: string) => ({ amount, currency: "USD" });
  const original: Transaction = {
    id: "fin17-ordinary-income",
    householdId: "fin17-household",
    accountId: "fin17-cash",
    date: "2026-02-13",
    name: "Synthetic income",
    amount: dollars("20.00"),
    type: "income",
    isPending: false,
    isRecurring: false,
    isExcludedFromReports: false,
    isExcludedFromBudget: false,
    isPrivate: false,
    createdAt: "2026-02-13T12:00:00.000Z",
    updatedAt: "2026-02-13T12:00:00.000Z",
  };
  let stored = original;
  const update = vi.spyOn(transactionsApi, "update").mockImplementation(async (id, input) => {
    if (id !== stored.id || !input.amount) {
      throw new Error("Expected an amount edit to the synthetic ordinary transaction");
    }
    stored = { ...stored, amount: input.amount, updatedAt: "2026-02-13T12:01:00.000Z" };
    return stored;
  });
  const readSummary = vi.spyOn(transactionsApi, "getSummary").mockImplementation(async (): Promise<TransactionSummary> => ({
    totalIncome: stored.amount,
    totalExpenses: dollars("0.00"),
    netFlow: stored.amount,
    transactionCount: 1,
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const start = "2026-02-01";
  const end = "2026-02-28";
  const filters = { accountId: original.accountId };
  const summaryKey = transactionKeys.summary(start, end, filters);
  const queryFilter = { queryKey: summaryKey, exact: true };

  try {
    const { result } = renderHook(() => ({
      summary: useTransactionSummary(start, end, filters),
      edit: useUpdateTransaction(),
    }), { wrapper });
    await waitFor(() => expect(result.current.summary.data?.totalIncome).toEqual(dollars("20.00")));
    const summaryQuery = client.getQueryCache().find(queryFilter);
    if (!summaryQuery) throw new Error("The mounted summary query is missing");
    expect(summaryQuery.isActive()).toBe(true);
    expect(summaryQuery.getObserversCount()).toBe(1);
    expect(readSummary).toHaveBeenCalledTimes(1);

    const data = { amount: dollars("35.00") };
    await act(async () => {
      const accepted = await result.current.edit.mutateAsync({ id: original.id, data });
      expect(accepted.amount).toEqual(data.amount);
      // If the mutation starts a refresh, await that existing request without initiating one.
      await summaryQuery.promise;
    });
    expect(update).toHaveBeenCalledExactlyOnceWith(original.id, data);
    expect(stored.amount).toEqual(data.amount);

    const cachedAfterEdit = client.getQueryData<TransactionSummary>(summaryKey)?.totalIncome;
    expect(cachedAfterEdit).toBeDefined();
    await waitFor(() => expect(result.current.summary.data?.totalIncome).toEqual(cachedAfterEdit));
    const mountedAfterEdit = result.current.summary.data?.totalIncome;
    const readsBeforeControl = readSummary.mock.calls.length;

    // The directed control establishes that this same observer can read the accepted amount.
    expect(summaryQuery.isActive()).toBe(true);
    await act(async () => { await client.invalidateQueries(queryFilter); });
    await waitFor(() => expect(result.current.summary.data?.totalIncome).toEqual(data.amount));
    expect(readSummary).toHaveBeenCalledTimes(readsBeforeControl + 1);
    expect(readSummary).toHaveBeenLastCalledWith({ startDate: start, endDate: end, ...filters }, expect.any(AbortSignal));

    expect(mountedAfterEdit, "The ordinary edit must refresh the already-mounted summary before the directed control").toEqual(data.amount);
  } finally {
    cleanup();
    client.clear();
    update.mockRestore();
    readSummary.mockRestore();
  }
});
