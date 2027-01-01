/** Check transaction writers against the report queries observed by mounted widgets. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import type { ReportsDebtResponse, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import { reportKeys, useReportsDebt, useReportsNetWorth, useReportsSubcategoryBreakdown } from "../use-reports";
import { useTransactionBulkMutations } from "@/pages/Transactions/useTransactionMutations";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));

// Mock toast (matches useTransactions.test.tsx convention)
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: vi.fn(),
  }),
}));

// Mock the API client (hoisted so it exists before vi.mock factories run)
const { mockTransactionsApi } = vi.hoisted(() => ({
  mockTransactionsApi: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    bulkDelete: vi.fn(),
    getSummary: vi.fn(),
    createTransfer: vi.fn(),
    updateTransfer: vi.fn(),
    review: vi.fn(),
  },
}));

vi.mock("@/lib/api", () => ({
  transactionsApi: mockTransactionsApi,
  generateIdempotencyKey: () => "test-idempotency-key",
}));

vi.mock("../useAccounts", () => ({
  accountKeys: {
    all: ["accounts"],
  },
}));

// Import after mocks
import {
  useCreateTransaction,
  useCreateTransfer,
  useUpdateTransfer,
  useUpdateTransaction,
  useDeleteTransaction,
  useReviewTransaction,
} from "../useTransactions";

/** Minimal shape of the invalidateQueries spy this file needs. */
type InvalidateQueriesSpy = {
  mock: { calls: Array<[{ queryKey?: unknown[] } | undefined, ...unknown[]]> };
};

/** Build a fresh QueryClient + wrapper, with invalidateQueries spied. */
function createSpiedWrapper() {
  const queryClient = new QueryClient({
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

  return { Wrapper, invalidateSpy, queryClient };
}

/** True if any invalidateQueries call targeted the "reports" query-key namespace. */
function invalidatedReports(invalidateSpy: InvalidateQueriesSpy): boolean {
  return invalidateSpy.mock.calls.some(([arg]) => {
    const queryKey = arg?.queryKey;
    return Array.isArray(queryKey) && queryKey[0] === "reports";
  });
}

function invalidatedKey(invalidateSpy: InvalidateQueriesSpy, key: string): boolean {
  return invalidateSpy.mock.calls.some(([arg]) => {
    const queryKey = arg?.queryKey;
    return Array.isArray(queryKey) && queryKey[0] === key;
  });
}

describe("useTransactions reports cache invalidation (audit v2 B2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refetches a fresh mounted net-worth report after each ledger mutation", async () => {
    const { Wrapper } = createSpiedWrapper();
    const reportFetch = vi.mocked(protectedFetch);
    const currency = "ZMW";
    function nextReport(netWorth: string) {
      reportFetch.mockResolvedValueOnce(Response.json({
        success: true, data: { latest: { netWorth: { amount: netWorth, currency } } },
      }));
    }
    const purchase = { accountId: "card", name: "Purchase", type: "expense" as const,
      date: "2026-01-10", amount: { amount: "45.50", currency } };
    mockTransactionsApi.create.mockResolvedValue({ transaction: { id: "p1" }, isDuplicate: false });
    mockTransactionsApi.update.mockResolvedValue({ id: "p1", name: purchase.name, amount: { amount: "65.50", currency } });
    mockTransactionsApi.delete.mockResolvedValue({ success: true });
    mockTransactionsApi.bulkDelete.mockResolvedValue({ successCount: 1, totalCount: 1 });
    mockTransactionsApi.createTransfer.mockResolvedValue({ isDuplicate: false });

    nextReport("4500.00");
    const { result } = renderHook(() => ({
      report: useReportsNetWorth({ from: "2026-01-01", to: "2026-01-31" }),
      create: useCreateTransaction(), update: useUpdateTransaction(), remove: useDeleteTransaction(),
      transfer: useCreateTransfer(), bulk: useTransactionBulkMutations(() => {}, () => {}),
    }), { wrapper: Wrapper });
    async function expectFresh(amount: string, reads: number) {
      await waitFor(() => {
        expect(result.current.report.data?.latest.netWorth.amount).toBe(amount);
        expect(result.current.report.isStale).toBe(false);
        expect(reportFetch).toHaveBeenCalledTimes(reads);
      });
    }
    await expectFresh("4500.00", 1);
    expect(reportFetch.mock.calls[0][0]).toMatch(/^\/api\/reports\/net-worth\?/);

    nextReport("4454.50");
    await act(async () => { await result.current.create.mutateAsync(purchase); });
    await expectFresh("4454.50", 2);
    nextReport("4434.50");
    await act(async () => { await result.current.update.mutateAsync({ id: "p1", data: { amount: { amount: "65.50", currency } } }); });
    await expectFresh("4434.50", 3);
    nextReport("4500.00");
    await act(async () => { await result.current.remove.mutateAsync("p1"); });
    await expectFresh("4500.00", 4);
    nextReport("4510.00");
    await act(async () => { await result.current.bulk.bulkDeleteMutation.mutateAsync(new Set(["other-expense"])); });
    await expectFresh("4510.00", 5);
    nextReport("4510.00");
    await act(async () => {
      await result.current.transfer.mutateAsync({ fromAccountId: "card", toAccountId: "cash", amount: purchase.amount });
    });
    await expectFresh("4510.00", 6);
  });

  it("invalidates reports caches when a transaction is created", async () => {
    mockTransactionsApi.create.mockResolvedValue({
      transaction: { id: "txn-1", name: "Groceries" },
      isDuplicate: false,
    });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();

    const { result } = renderHook(() => useCreateTransaction(), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync({
      accountId: "acc-1",
      amount: { amount: "10.00", currency: "ZMW" },
      type: "expense",
      date: "2026-07-13",
      name: "Groceries",
    });

    await waitFor(() => {
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
  });

  it("invalidates reports caches when a transaction is updated", async () => {
    mockTransactionsApi.update.mockResolvedValue({
      id: "txn-1",
      name: "Updated",
    });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();

    const { result } = renderHook(() => useUpdateTransaction(), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync({
      id: "txn-1",
      data: { name: "Updated" },
    });

    await waitFor(() => {
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
  });

  it("invalidates reports caches when a transaction is deleted", async () => {
    mockTransactionsApi.delete.mockResolvedValue({ success: true });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();

    const { result } = renderHook(() => useDeleteTransaction(), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync("txn-1");

    await waitFor(() => {
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
  });

  it("invalidates reports caches when a transfer is created", async () => {
    mockTransactionsApi.createTransfer.mockResolvedValue({
      outflow: { id: "txn-out" },
      inflow: { id: "txn-in" },
      isDuplicate: false,
    });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();

    const { result } = renderHook(() => useCreateTransfer(), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync({
      fromAccountId: "acc-1",
      toAccountId: "acc-2",
      amount: { amount: "50.00", currency: "ZMW" },
    });

    await waitFor(() => {
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
  });

  it("invalidates budgets, categories, and reports caches when a transfer is updated", async () => {
    // Audit v2 finding: "Transfer-update mutation omits budget/category/report
    // invalidation" - assert all three are fixed together.
    mockTransactionsApi.updateTransfer.mockResolvedValue({
      outflow: { id: "txn-out" },
      inflow: { id: "txn-in" },
    });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();

    const { result } = renderHook(() => useUpdateTransfer(), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync({
      id: "transfer-1",
      data: {
        fromAccountId: "acc-1",
        toAccountId: "acc-2",
        amount: { amount: "75.00", currency: "ZMW" },
      },
    });

    await waitFor(() => {
      expect(invalidatedKey(invalidateSpy, "budgets")).toBe(true);
      expect(invalidatedKey(invalidateSpy, "categories")).toBe(true);
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
  });

  it("invalidates reports caches when a transaction review status changes", async () => {
    mockTransactionsApi.review.mockResolvedValue({
      id: "txn-1",
      reviewedAt: "2026-07-13T00:00:00.000Z",
    });
    const { Wrapper, invalidateSpy } = createSpiedWrapper();

    const { result } = renderHook(() => useReviewTransaction(), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync({ id: "txn-1", reviewed: true });

    await waitFor(() => {
      expect(invalidatedReports(invalidateSpy)).toBe(true);
    });
  });
});

describe("debt report reads after a liability transfer", () => {
  const reportFetch = vi.mocked(protectedFetch);
  const range = { from: "2026-01-01", to: "2026-01-31" };
  const reportParams = { ...range, timezone: "Africa/Lusaka" };
  const subcategoryParams = { ...reportParams, type: "debt" } as const;
  const analysisPath = "/api/reports/debt";
  const subcategoryPath = "/api/reports/spending/subcategory";
  const analysisKey = reportKeys.debt(reportParams);
  const subcategoryKey = reportKeys.subcategoryBreakdown(subcategoryParams);
  const money = (amount: string) => ({ amount, currency: "ZMW" });
  const transfer = { fromAccountId: "checking", toAccountId: "card", date: "2026-01-10", amount: money("47.25") };
  const edit = { id: "transfer-1", data: { ...transfer, amount: money("63.70") } };
  const legs = { outflow: { id: "transfer-out" }, inflow: { id: "transfer-in" } };

  type PendingRead = { signal?: AbortSignal | null; reply: (response: Response) => void };

  function mountDebtReads() {
    const { Wrapper, queryClient, invalidateSpy } = createSpiedWrapper();
    const analysisReads: PendingRead[] = [];
    const subcategoryReads: PendingRead[] = [];
    reportFetch.mockImplementation((input, options) => {
      const url = new URL(String(input), "https://example.test");
      if (url.pathname !== analysisPath && url.pathname !== subcategoryPath) {
        throw new Error(`Unexpected report read: ${url.pathname}`);
      }
      const analysis = url.pathname === analysisPath;
      expect(Object.fromEntries(url.searchParams)).toEqual(analysis ? reportParams : subcategoryParams);
      expect(options?.method ?? "GET").toBe("GET");
      const response = Promise.withResolvers<Response>();
      (analysis ? analysisReads : subcategoryReads).push({ signal: options?.signal, reply: response.resolve });
      return response.promise;
    });
    const { result } = renderHook(() => ({
      analysis: useReportsDebt(range),
      subcategory: useReportsSubcategoryBreakdown({ ...range, type: "debt" }),
      create: useCreateTransfer(),
      update: useUpdateTransfer(),
    }), { wrapper: Wrapper });

    async function reply(index: number, paid: string, balance: string) {
      const value = money(paid);
      const analysis: ReportsDebtResponse = {
        range: { ...range, currency: "ZMW" }, elapsedMonths: 1, totalDebt: money(balance),
        debtByType: [{ type: "credit_card", balance: money(balance), accounts: 1 }],
        paymentTrend: [{ period: "Jan 2026", periodStart: range.from, amount: value }],
        topDebtAccounts: [{ id: "card", name: "Liability card", balance: money(balance), type: "credit_card" }],
      };
      const subcategory: ReportsSubcategoryBreakdownResponse = {
        range: analysis.range, type: "debt", groupedBy: "liabilityAccount", total: value,
        items: paid === "0.00" ? [] : [{ id: "card", label: "Liability card", value, percent: 100 }],
      };
      await act(async () => {
        analysisReads[index].reply(Response.json({ success: true, data: analysis }));
        subcategoryReads[index].reply(Response.json({ success: true, data: subcategory }));
      });
      return { analysis, subcategory };
    }

    function expectReadCount(count: number) {
      expect(reportFetch).toHaveBeenCalledTimes(count * 2);
      expect(analysisReads).toHaveLength(count);
      expect(subcategoryReads).toHaveLength(count);
    }

    return { result, queryClient, invalidateSpy, analysisReads, subcategoryReads, reply, expectReadCount };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    reportFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
    reportFetch.mockReset();
  });

  it("supersedes both cold reads on transfer creation and supersedes both replacements on edit", async () => {
    mockTransactionsApi.createTransfer.mockResolvedValueOnce({ ...legs, isDuplicate: false });
    mockTransactionsApi.updateTransfer.mockResolvedValueOnce(legs);
    const reads = mountDebtReads();
    await waitFor(() => reads.expectReadCount(1));

    await act(async () => { await reads.result.current.create.mutateAsync(transfer); });
    await waitFor(() => reads.expectReadCount(2));
    expect(reads.analysisReads[0].signal?.aborted).toBe(true);
    expect(reads.subcategoryReads[0].signal?.aborted).toBe(true);

    await act(async () => { await reads.result.current.update.mutateAsync(edit); });
    await waitFor(() => reads.expectReadCount(3));
    expect(reads.analysisReads[1].signal?.aborted).toBe(true);
    expect(reads.subcategoryReads[1].signal?.aborted).toBe(true);
    expect(reads.result.current.analysis.data).toBeUndefined();
    expect(reads.result.current.subcategory.data).toBeUndefined();

    const latest = await reads.reply(2, "63.70", "436.30");
    await waitFor(() => {
      expect(reads.result.current.analysis.data).toEqual(latest.analysis);
      expect(reads.result.current.subcategory.data).toEqual(latest.subcategory);
    });
    await reads.reply(1, "47.25", "452.75");
    await reads.reply(0, "0.00", "500.00");
    expect(reads.result.current.analysis.data).toEqual(latest.analysis);
    expect(reads.result.current.subcategory.data).toEqual(latest.subcategory);
    expect(reads.queryClient.getQueryData(analysisKey)).toEqual(latest.analysis);
    expect(reads.queryClient.getQueryData(subcategoryKey)).toEqual(latest.subcategory);
    reads.expectReadCount(3);
  });

  it("does not invalidate confirmed debt reports after transfers are definitively refused", async () => {
    const refusal = Object.assign(new Error("Transfer validation failed"), { status: 422, code: "VALIDATION_ERROR" });
    mockTransactionsApi.createTransfer.mockRejectedValueOnce(refusal);
    mockTransactionsApi.updateTransfer.mockRejectedValueOnce(refusal);
    const reads = mountDebtReads();
    await waitFor(() => reads.expectReadCount(1));
    const prior = await reads.reply(0, "0.00", "500.00");
    await waitFor(() => {
      expect(reads.result.current.analysis.data).toEqual(prior.analysis);
      expect(reads.result.current.subcategory.data).toEqual(prior.subcategory);
    });

    await act(async () => {
      await expect(reads.result.current.create.mutateAsync(transfer)).rejects.toBe(refusal);
      await expect(reads.result.current.update.mutateAsync(edit)).rejects.toBe(refusal);
    });
    expect(invalidatedReports(reads.invalidateSpy)).toBe(false);
    expect(reads.result.current.analysis.data).toEqual(prior.analysis);
    expect(reads.result.current.subcategory.data).toEqual(prior.subcategory);
    reads.expectReadCount(1);
  });

  it("does not recheck debt reports after a transfer edit acknowledgement from a retired operation", async () => {
    const operation = createOperationLifetime({ subject: "member", household: "household" });
    activateOperationLifetime(operation);
    const ack = Promise.withResolvers<typeof legs>();
    mockTransactionsApi.updateTransfer.mockReturnValueOnce(ack.promise);
    try {
      const reads = mountDebtReads();
      await waitFor(() => reads.expectReadCount(1));
      const prior = await reads.reply(0, "0.00", "500.00");
      await waitFor(() => {
        expect(reads.result.current.analysis.data).toEqual(prior.analysis);
        expect(reads.result.current.subcategory.data).toEqual(prior.subcategory);
      });

      const { finished } = await act(async () => ({ finished: reads.result.current.update.mutateAsync(edit) }));
      await waitFor(() => expect(mockTransactionsApi.updateTransfer).toHaveBeenCalledExactlyOnceWith(edit.id, edit.data));
      await act(async () => {
        retireOperationLifetime(operation);
        ack.resolve(legs);
        expect(await finished).toEqual(legs);
      });
      expect(invalidatedReports(reads.invalidateSpy)).toBe(false);
      expect(reads.result.current.analysis.data).toEqual(prior.analysis);
      expect(reads.result.current.subcategory.data).toEqual(prior.subcategory);
      reads.expectReadCount(1);
    } finally {
      if (operation.active) retireOperationLifetime(operation);
    }
  });
});
