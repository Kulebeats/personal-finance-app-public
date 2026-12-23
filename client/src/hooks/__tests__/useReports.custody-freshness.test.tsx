import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { accountsApi, type Account } from "@/lib/api";
import {
  activateOperationLifetime,
  createOperationLifetime,
  retireOperationLifetime,
} from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import type { ReportsSankeyResponse, ReportsTransactionsResponse } from "@shared/reports";
import { useUpdateAccount, useUpdateAccountSettings } from "../useAccounts";
import { reportKeys, useReportsSankey, useReportsTransactions, useReportsTransactionsInfinite } from "../use-reports";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka" }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const fetchReport = vi.mocked(protectedFetch);
const clients: QueryClient[] = [];
const dateRange = { from: "2026-01-01", to: "2026-01-31" };
const sankeyParams = { ...dateRange, mode: "income_to_expense_groups" } as const;
const transactionParams = { ...dateRange, accountId: "account-1" };
const amount = { amount: "20.00", currency: "ZMW" };
const timestamp = "2026-01-31T00:00:00.000Z";

function createReportClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return {
    client,
    wrapper: ({ children }: { children: ReactNode }) =>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  };
}

function graph(label: string): ReportsSankeyResponse {
  return {
    mode: sankeyParams.mode,
    range: { ...dateRange, baseCurrency: "ZMW" },
    totals: { income: amount, expenses: amount, savings: amount },
    sankey: { nodes: [{ id: label, label }], links: [] },
    generatedAt: timestamp,
  };
}

function page(name: string, nextCursor: string | null): ReportsTransactionsResponse {
  return {
    page: { limit: 1, nextCursor },
    items: [{
      id: name, name, date: dateRange.from, type: "expense", amount, signedAmount: amount,
      currency: "ZMW", baseCurrency: "ZMW", amountBase: amount, signedAmountBase: amount,
      isPending: false,
    }],
    generatedAt: timestamp,
  };
}

function success(data: ReportsSankeyResponse | ReportsTransactionsResponse) {
  return Response.json({ success: true, data });
}

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  retireOperationLifetime();
  vi.restoreAllMocks();
  fetchReport.mockReset();
});

it.each(["focus", "reconnect"] as const)(
  "replaces a still pending first Sankey read on %s and drops its late result",
  async event => {
    const { wrapper } = createReportClient();
    const stale = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    fetchReport.mockImplementationOnce(() => stale.promise).mockImplementationOnce(() => current.promise);
    if (event === "focus") focusManager.setFocused(false);
    const { result } = renderHook(() => useReportsSankey(sankeyParams), { wrapper });
    await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
    const originalSignal = fetchReport.mock.calls[0][1]?.signal;
    expect(originalSignal).toBeInstanceOf(AbortSignal);

    act(() => {
      if (event === "focus") focusManager.setFocused(true);
      else {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
    });
    await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
    expect(originalSignal?.aborted).toBe(true);
    await act(async () => stale.resolve(success(graph("earlier private label"))));
    expect(result.current.data).toBeUndefined();
    expect(result.current.dataUpdatedAt).toBe(0);
    expect(result.current.isLoading).toBe(true);

    await act(async () => current.resolve(success(graph("current label"))));
    await waitFor(() => expect(result.current.data?.sankey.nodes[0].label).toBe("current label"));
  },
);

it("withholds a warm graph on remount and an offline reactivation, then exposes a typed refusal", async () => {
  const { wrapper } = createReportClient();
  fetchReport.mockImplementationOnce(async () => success(graph("private label")));
  const mounted = renderHook(() => useReportsSankey(sankeyParams), { wrapper });
  await waitFor(() => expect(mounted.result.current.data?.generatedAt).toBe(timestamp));
  mounted.unmount();

  const remountRead = Promise.withResolvers<Response>();
  fetchReport.mockImplementationOnce(() => remountRead.promise);
  const { result, rerender } = renderHook(
    ({ enabled }) => useReportsSankey(sankeyParams, { enabled }), { wrapper, initialProps: { enabled: true } },
  );
  await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
  expect(result.current.data).toBeUndefined();
  expect(result.current.isLoading).toBe(true);
  await act(async () => remountRead.resolve(success(graph("current label"))));
  await waitFor(() => expect(result.current.data?.sankey.nodes[0].label).toBe("current label"));

  rerender({ enabled: false });
  act(() => onlineManager.setOnline(false));
  rerender({ enabled: true });
  expect(result.current.fetchStatus).toBe("paused");
  expect(result.current.data).toBeUndefined();
  expect(result.current.isLoading).toBe(true);
  expect(fetchReport).toHaveBeenCalledTimes(2);

  fetchReport.mockImplementationOnce(async () => Response.json({
    success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE", message: "Report unavailable" },
  }, { status: 422 }));
  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(result.current.error).toMatchObject({ status: 422, code: "FINANCIAL_DATA_UNAVAILABLE" }));
  expect(result.current.data).toBeUndefined();
  expect(result.current.dataUpdatedAt).toBe(0);
  expect(result.current.isLoading).toBe(false);
});

it.each(["privacy cleared", "ownership cleared", "transactions hidden"] as const)(
  "refreshes active Sankey and both distinct drill-down caches after %s",
  async change => {
    const { client, wrapper } = createReportClient();
    const update = vi.spyOn(accountsApi, "update").mockImplementation(async () => {
      changed = true;
      return { id: transactionParams.accountId, name: "Account" } as Account;
    });
    const settings = vi.spyOn(accountsApi, "updateSettings").mockImplementation(async () => {
      changed = true;
      return { id: transactionParams.accountId, name: "Account" } as Account;
    });
    let changed = false;
    const graphRead = Promise.withResolvers<Response>();
    const transactionReads = Promise.withResolvers<void>();
    const inactive = reportKeys.sankey({ ...sankeyParams, from: "2025-01-01" });
    const unrelated = ["reports", "cashflow", dateRange];
    client.setQueryData(inactive, graph("inactive graph"));
    client.setQueryData(unrelated, { stable: true });
    fetchReport.mockImplementation(async input => {
      const url = new URL(String(input), "https://example.test");
      if (url.pathname === "/api/reports/sankey") return changed ? graphRead.promise : success(graph("before"));
      expect(url.pathname).toBe("/api/reports/transactions");
      const cursor = url.searchParams.get("cursor");
      if (!changed) return success(cursor ? page("old second page", null) : page("old first page", "old-cursor"));
      await transactionReads.promise;
      return success(cursor ? page("new second page", null) : page("new first page", "new-cursor"));
    });
    const { result } = renderHook(() => ({
      graph: useReportsSankey(sankeyParams),
      finite: useReportsTransactions(transactionParams),
      infinite: useReportsTransactionsInfinite(transactionParams),
      update: useUpdateAccount(),
      settings: useUpdateAccountSettings(),
    }), { wrapper });
    await waitFor(() => {
      expect(result.current.graph.data?.sankey.nodes[0].id).toBe("before");
      expect(result.current.finite.data?.items[0].name).toBe("old first page");
      expect(result.current.infinite.data?.pages[0].items[0].name).toBe("old first page");
    });
    await act(async () => { await result.current.infinite.fetchNextPage(); });
    await waitFor(() => expect(result.current.infinite.data?.pages[1].items[0].name).toBe("old second page"));

    await act(async () => {
      if (change === "transactions hidden") {
        await result.current.settings.mutateAsync({ id: transactionParams.accountId, settings: { hideTransactions: true } });
      } else {
        const data = change === "privacy cleared" ? { isPrivate: false } : { ownerUserId: null };
        await result.current.update.mutateAsync({ id: transactionParams.accountId, data });
      }
    });
    expect(update.mock.calls.length + settings.mock.calls.length).toBe(1);
    await waitFor(() => {
      expect(result.current.graph.data).toBeUndefined();
      expect(result.current.finite.data).toBeUndefined();
      expect(result.current.infinite.data).toBeUndefined();
      expect(result.current.infinite.hasNextPage).toBe(false);
      expect(client.getQueryState(inactive)?.isInvalidated).toBe(true);
    });
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
    expect(fetchReport.mock.calls.some(([url]) => String(url).includes("2025-01-01"))).toBe(false);

    await act(async () => {
      graphRead.resolve(success(graph("after")));
      transactionReads.resolve();
    });
    await waitFor(() => {
      expect(result.current.graph.data?.sankey.nodes[0].id).toBe("after");
      expect(result.current.finite.data?.items[0].name).toBe("new first page");
      expect(result.current.infinite.data?.pages.map(entry => entry.items[0].name))
        .toEqual(["new first page", "new second page"]);
    });
    expect(fetchReport.mock.calls.map(([url]) => new URL(String(url), "https://example.test").searchParams.get("cursor"))
      .filter(Boolean)).toEqual(["old-cursor", "new-cursor"]);
  },
);

it("leaves the report cache alone after a metadata-only write, rejected write, or retired operation", async () => {
  const { client, wrapper } = createReportClient();
  const origin = createOperationLifetime();
  activateOperationLifetime(origin);
  const late = Promise.withResolvers<Account>();
  const account = { id: transactionParams.accountId, name: "Renamed" } as Account;
  vi.spyOn(accountsApi, "update").mockResolvedValueOnce(account)
    .mockRejectedValueOnce(new Error("Custody change refused"))
    .mockImplementationOnce(() => late.promise);
  fetchReport.mockImplementation(async () => success(graph("visible")));
  const { result } = renderHook(() => ({
    graph: useReportsSankey(sankeyParams), update: useUpdateAccount(),
  }), { wrapper });
  await waitFor(() => expect(result.current.graph.data?.generatedAt).toBe(timestamp));
  await act(async () => {
    await result.current.update.mutateAsync({ id: account.id, data: { name: account.name } });
    await expect(result.current.update.mutateAsync({ id: account.id, data: { isPrivate: true } }))
      .rejects.toThrow("Custody change refused");
  });
  const completed = await act(async () => ({
    write: result.current.update.mutateAsync({ id: account.id, data: { ownerUserId: null } }),
  }));
  await waitFor(() => expect(accountsApi.update).toHaveBeenCalledTimes(3));
  activateOperationLifetime(createOperationLifetime());
  await act(async () => {
    late.resolve(account);
    await completed.write;
  });
  expect(fetchReport).toHaveBeenCalledTimes(1);
  expect(client.getQueryState(reportKeys.sankey({ ...sankeyParams, timezone: "Africa/Lusaka" }))
    ?.isInvalidated).toBe(false);
});
