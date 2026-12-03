/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import {
  transactionsApi,
  type ListTransactionsParams,
  type Transaction,
  type TransactionSummary,
  type UpdateTransferInput,
} from "@/lib/api";
import { transactionKeys, useInfiniteTransactions, useTransactionSummary, useUpdateTransfer } from "../useTransactions";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

type Scope = Required<Pick<ListTransactionsParams, "accountId" | "startDate" | "endDate">>;

const pageSize = 50;

function useMountedScope({ accountId, startDate, endDate }: Scope) {
  const summary = useTransactionSummary(startDate, endDate, { accountId });
  const list = useInfiniteTransactions({ accountId, startDate, endDate, limit: pageSize });
  return { summary, list };
}

const zero = { amount: "0.00", currency: "USD" };

function transferSummary(count: number, first: string | null, last: string | null): TransactionSummary {
  return {
    totalIncome: zero,
    totalExpenses: zero,
    netFlow: zero,
    largestIncome: zero,
    largestExpense: zero,
    transactionCount: count,
    firstTransactionDate: first,
    lastTransactionDate: last,
  };
}

it("refreshes the mounted summaries and infinite lists for both account pairs when a versioned transfer moves to a new month", async () => {
  const originalFrom = "00000000-0000-4000-8000-000000000001";
  const originalTo = "00000000-0000-4000-8000-000000000002";
  const replacementFrom = "00000000-0000-4000-8000-000000000003";
  const replacementTo = "00000000-0000-4000-8000-000000000004";
  const oldDate = "2026-02-28";
  const newDate = "2026-03-01";
  const originalVersion = "2026-02-28T12:00:00.000Z";
  const acceptedVersion = "2026-03-01T12:01:00.000Z";

  const common: Omit<Transaction, "id" | "accountId" | "transferAccountId" | "isTransferIn"> = {
    householdId: "00000000-0000-4000-8000-000000000005",
    transferTransactionId: "00000000-0000-4000-8000-000000000006",
    type: "transfer",
    name: "Synthetic transfer",
    date: oldDate,
    amount: { amount: "45.00", currency: "USD" },
    currency: "USD",
    ownerUserId: null,
    isPending: false,
    isRecurring: false,
    isExcludedFromReports: false,
    isExcludedFromBudget: false,
    isPrivate: false,
    createdAt: originalVersion,
    updatedAt: originalVersion,
  };
  const original = {
    outflow: {
      ...common,
      id: "00000000-0000-4000-8000-000000000007",
      accountId: originalFrom,
      transferAccountId: originalTo,
      isTransferIn: false,
    },
    inflow: {
      ...common,
      id: "00000000-0000-4000-8000-000000000008",
      accountId: originalTo,
      transferAccountId: originalFrom,
      isTransferIn: true,
    },
  };
  const edit: UpdateTransferInput = {
    fromAccountId: replacementFrom,
    toAccountId: replacementTo,
    date: newDate,
    amount: common.amount,
    expectedUpdatedAt: originalVersion,
  };
  const moved = {
    outflow: {
      ...original.outflow,
      accountId: replacementFrom,
      transferAccountId: replacementTo,
      date: newDate,
      updatedAt: acceptedVersion,
    },
    inflow: {
      ...original.inflow,
      accountId: replacementTo,
      transferAccountId: replacementFrom,
      date: newDate,
      updatedAt: acceptedVersion,
    },
  };

  let stored = original;
  const writeTransfer = vi.spyOn(transactionsApi, "updateTransfer").mockImplementation(async (id, input) => {
    const { fromAccountId, toAccountId, date, amount, expectedUpdatedAt } = input;
    if (id !== stored.outflow.id || expectedUpdatedAt !== stored.outflow.updatedAt ||
        fromAccountId !== replacementFrom || toAccountId !== replacementTo || date !== newDate ||
        amount.amount !== common.amount.amount || amount.currency !== common.amount.currency) {
      throw new Error("Expected a versioned move of the linked transfer to the replacement accounts and date");
    }
    stored = {
      outflow: { ...stored.outflow, accountId: fromAccountId, transferAccountId: toAccountId, date, amount, updatedAt: acceptedVersion },
      inflow: { ...stored.inflow, accountId: toAccountId, transferAccountId: fromAccountId, date, amount, updatedAt: acceptedVersion },
    };
    return stored;
  });

  type Read = { kind: "summary" | "list"; params: ListTransactionsParams; version: string };
  const reads: Read[] = [];
  const rowsFor = (params: ListTransactionsParams) => {
    const { accountId, startDate, endDate } = params;
    return [stored.outflow, stored.inflow].filter(leg =>
      (!accountId || leg.accountId === accountId) &&
      (!startDate || startDate <= leg.date) &&
      (!endDate || leg.date <= endDate));
  };
  const readSummary = vi.spyOn(transactionsApi, "getSummary").mockImplementation(async (params) => {
    reads.push({ kind: "summary", params, version: stored.outflow.updatedAt });
    const dates = rowsFor(params).map(row => row.date).sort();
    // Transfer legs count as rows and set date bounds. Their amounts do not enter flows.
    return transferSummary(dates.length, dates[0] ?? null, dates.at(-1) ?? null);
  });
  const readList = vi.spyOn(transactionsApi, "list").mockImplementation(async (params = {}) => {
    reads.push({ kind: "list", params, version: stored.outflow.updatedAt });
    const { limit = pageSize, offset = 0 } = params;
    const rows = rowsFor(params);
    const transactions = rows.slice(offset, offset + limit);
    return {
      transactions,
      pagination: {
        limit, offset, count: rows.length, totalCount: rows.length, total: rows.length,
        page: Math.floor(offset / limit), pageSize: transactions.length,
        hasNext: offset + transactions.length < rows.length, hasPrev: offset > 0,
      },
    };
  });

  const scopes = {
    oldSource: { accountId: originalFrom, startDate: "2026-02-01", endDate: oldDate },
    oldDestination: { accountId: originalTo, startDate: "2026-02-01", endDate: oldDate },
    newSource: { accountId: replacementFrom, startDate: newDate, endDate: "2026-03-31" },
    newDestination: { accountId: replacementTo, startDate: newDate, endDate: "2026-03-31" },
  };
  const empty = { summary: transferSummary(0, null, null), transactions: [], listCount: 0 };
  const withLeg = (leg: Transaction, date: string) => ({
    summary: transferSummary(1, date, date), transactions: [leg], listCount: 1,
  });
  const before = {
    oldSource: withLeg(original.outflow, oldDate), oldDestination: withLeg(original.inflow, oldDate),
    newSource: empty, newDestination: empty,
  };
  const after = {
    oldSource: empty, oldDestination: empty,
    newSource: withLeg(moved.outflow, newDate), newDestination: withLeg(moved.inflow, newDate),
  };
  const expectedReads = (version: string): Read[] => Object.values(scopes).flatMap<Read>(params => [
    { kind: "summary", params, version },
    { kind: "list", params: { ...params, limit: pageSize, offset: 0 }, version },
  ]);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;

  try {
    const { result } = renderHook(() => ({
      views: {
        oldSource: useMountedScope(scopes.oldSource),
        oldDestination: useMountedScope(scopes.oldDestination),
        newSource: useMountedScope(scopes.newSource),
        newDestination: useMountedScope(scopes.newDestination),
      },
      update: useUpdateTransfer(),
    }), { wrapper });

    const mounted = () => Object.fromEntries(Object.entries(result.current.views).map(([scope, { summary, list }]) => [
      scope, {
        summary: summary.data,
        transactions: list.data?.pages.flatMap(page => page.transactions),
        listCount: list.data?.pages[0]?.pagination.totalCount,
      },
    ]));

    await waitFor(() => {
      expect(mounted()).toEqual(before);
      expect(reads).toEqual(expect.arrayContaining(expectedReads(originalVersion)));
    });
    expect(client.getQueryCache().findAll({ queryKey: transactionKeys.all, type: "active" })).toHaveLength(8);

    const readsBeforeEdit = reads.length;
    await act(async () => {
      const accepted = await result.current.update.mutateAsync({ id: original.outflow.id, data: edit });
      expect(accepted).toEqual(moved);
    });
    expect(writeTransfer).toHaveBeenCalledExactlyOnceWith(original.outflow.id, edit);

    const expectFreshScopes = (since: number, message: string) => {
      expect({ mounted: mounted(), reads: reads.slice(since) }, message).toEqual({
        mounted: after,
        reads: expect.arrayContaining(expectedReads(acceptedVersion)),
      });
    };

    try {
      await waitFor(() => expectFreshScopes(readsBeforeEdit, "The edit must refresh both query families in all four mounted scopes"));
    } catch (automaticRefreshFailure) {
      // Directed reads diagnose the stale observers and cannot turn the regression green.
      const readsBeforeControl = reads.length;
      await act(async () => {
        await Promise.all(Object.values(result.current.views).flatMap(({ summary, list }) => [summary.refetch(), list.refetch()]));
      });
      await waitFor(() => expectFreshScopes(readsBeforeControl, "Directed refetches must read the accepted transfer version in every scope"));
      throw automaticRefreshFailure;
    }
  } finally {
    cleanup();
    client.clear();
    writeTransfer.mockRestore();
    readSummary.mockRestore();
    readList.mockRestore();
  }
});
