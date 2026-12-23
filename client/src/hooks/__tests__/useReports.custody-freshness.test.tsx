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
const transactionParams = { ...dateRange, accountId: "00000000-0000-4000-8000-000000000031" };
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

it.each([
  { status: 403, code: "FORBIDDEN" },
  { status: 422, code: "FINANCIAL_DATA_UNAVAILABLE" },
])("withholds a warm graph on remount, offline reactivation and $status refusal", async ({ status, code }) => {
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
    success: false, error: { code, message: "Report unavailable" },
  }, { status }));
  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(result.current.error).toMatchObject({ status, code }));
  expect(result.current.data).toBeUndefined();
  expect(result.current.dataUpdatedAt).toBe(0);
  expect(result.current.isLoading).toBe(false);
});

it("abandons the in-flight graph when the view is deactivated, then requests it anew when enabled", async () => {
  const { wrapper } = createReportClient();
  const inactive = Promise.withResolvers<Response>();
  fetchReport.mockImplementationOnce(() => inactive.promise)
    .mockImplementationOnce(async () => success(graph("reopened graph")));
  const { result, rerender } = renderHook(
    ({ enabled }) => useReportsSankey(sankeyParams, { enabled }), { wrapper, initialProps: { enabled: true } },
  );
  await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
  const signal = fetchReport.mock.calls[0][1]?.signal;

  rerender({ enabled: false });
  expect(signal?.aborted).toBe(true);
  expect(result.current.data).toBeUndefined();
  rerender({ enabled: true });
  await waitFor(() => expect(result.current.data?.sankey.nodes[0].label).toBe("reopened graph"));

  await act(async () => inactive.resolve(success(graph("before reactivation"))));
  expect(result.current.data?.sankey.nodes[0].label).toBe("reopened graph");
});

it("keeps a fresh refusal after the earlier remount request succeeds late", async () => {
  const { wrapper } = createReportClient();
  const superseded = Promise.withResolvers<Response>();
  fetchReport.mockImplementationOnce(async () => success(graph("previously visible")))
    .mockImplementationOnce(() => superseded.promise)
    .mockImplementationOnce(async () => Response.json({
      success: false, error: { code: "FORBIDDEN", message: "Report access changed" },
    }, { status: 403 }));
  const first = renderHook(() => useReportsSankey(sankeyParams), { wrapper });
  await waitFor(() => expect(first.result.current.data?.generatedAt).toBe(timestamp));
  first.unmount();

  const remounted = renderHook(() => useReportsSankey(sankeyParams), { wrapper });
  await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
  const supersededSignal = fetchReport.mock.calls[1][1]?.signal;
  expect(remounted.result.current.data).toBeUndefined();
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await waitFor(() => expect(remounted.result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" }));
  expect(supersededSignal?.aborted).toBe(true);

  await act(async () => superseded.resolve(success(graph("late private graph"))));
  expect(remounted.result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" });
  expect(remounted.result.current.data).toBeUndefined();
  expect(remounted.result.current.dataUpdatedAt).toBe(0);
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
    const preWriteRead = Promise.withResolvers<Response>();
    let holdPreWriteRead = false;
    const signals: { preWrite?: AbortSignal | null } = {};
    const inactive = reportKeys.sankey({ ...sankeyParams, from: "2025-01-01", timezone: "Africa/Lusaka" });
    const unrelated = ["reports", "cashflow", dateRange];
    client.setQueryData(inactive, graph("inactive graph"));
    client.setQueryData(unrelated, { stable: true });
    fetchReport.mockImplementation(async (input, init) => {
      const url = new URL(String(input), "https://example.test");
      if (url.pathname === "/api/reports/sankey") return changed ? graphRead.promise : success(graph("before"));
      expect(url.pathname).toBe("/api/reports/transactions");
      const cursor = url.searchParams.get("cursor");
      if (!changed && holdPreWriteRead) {
        signals.preWrite = init?.signal;
        return preWriteRead.promise;
      }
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

    holdPreWriteRead = true;
    act(() => { void result.current.finite.refetch(); });
    await waitFor(() => expect(signals.preWrite).toBeInstanceOf(AbortSignal));
    await act(async () => {
      if (change === "transactions hidden") {
        await result.current.settings.mutateAsync({ id: transactionParams.accountId, settings: { hideTransactions: true } });
      } else {
        const data = change === "privacy cleared" ? { isPrivate: false } : { ownerUserId: null };
        await result.current.update.mutateAsync({ id: transactionParams.accountId, data });
      }
    });
    expect(update.mock.calls.length + settings.mock.calls.length).toBe(1);
    expect(signals.preWrite?.aborted).toBe(true);
    await act(async () => preWriteRead.resolve(success(page("earlier private row", "old-cursor"))));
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

it("keeps the new infinite page and cursor when a pre-custody next page finishes last", async () => {
  const { wrapper } = createReportClient();
  const oldNext = Promise.withResolvers<Response>();
  const newFirst = Promise.withResolvers<Response>();
  let changed = false;
  const signals: { oldNext?: AbortSignal | null } = {};
  vi.spyOn(accountsApi, "update").mockImplementation(async () => {
    changed = true;
    return { id: transactionParams.accountId, name: "Account" } as Account;
  });
  fetchReport.mockImplementation(async (input, init) => {
    const cursor = new URL(String(input), "https://example.test").searchParams.get("cursor");
    if (cursor === "old-next") {
      signals.oldNext = init?.signal;
      return oldNext.promise;
    }
    if (cursor === "new-next") return success(page("current next", null));
    if (cursor) throw new Error("Unexpected cursor " + cursor);
    if (changed) return newFirst.promise;
    return success(page("old first", "old-next"));
  });
  const { result } = renderHook(() => ({
    infinite: useReportsTransactionsInfinite(transactionParams),
    update: useUpdateAccount(),
  }), { wrapper });
  await waitFor(() => expect(result.current.infinite.data?.pages[0].items[0].name).toBe("old first"));
  act(() => { void result.current.infinite.fetchNextPage(); });
  await waitFor(() => expect(signals.oldNext).toBeInstanceOf(AbortSignal));

  await act(async () => {
    await result.current.update.mutateAsync({ id: transactionParams.accountId, data: { isPrivate: true } });
  });
  expect(signals.oldNext?.aborted).toBe(true);
  await waitFor(() => {
    expect(result.current.infinite.data).toBeUndefined();
    expect(result.current.infinite.hasNextPage).toBe(false);
  });
  await act(async () => newFirst.resolve(success(page("current first", "new-next"))));
  await waitFor(() => expect(result.current.infinite.data?.pages[0].items[0].name).toBe("current first"));

  await act(async () => oldNext.resolve(success(page("late private page", "forbidden-next"))));
  expect(result.current.infinite.data?.pages.map(entry => entry.items[0].name)).toEqual(["current first"]);
  expect(result.current.infinite.data?.pages[0].page.nextCursor).toBe("new-next");
  expect(result.current.infinite.hasNextPage).toBe(true);

  await act(async () => { await result.current.infinite.fetchNextPage(); });
  await waitFor(() => expect(result.current.infinite.data?.pages.map(entry => entry.items[0].name))
    .toEqual(["current first", "current next"]));
  expect(result.current.infinite.hasNextPage).toBe(false);
});

it("cannot use a saved pagination callback to cancel a newer custody refresh", async () => {
  const { wrapper } = createReportClient();
  const refresh = Promise.withResolvers<Response>();
  const account = { id: transactionParams.accountId, name: "Account" } as Account;
  vi.spyOn(accountsApi, "update").mockResolvedValue(account);
  fetchReport.mockImplementationOnce(async () => success(page("old first", "old-next")))
    .mockImplementationOnce(() => refresh.promise)
    .mockImplementationOnce(async input => {
      const { searchParams } = new URL(String(input), "https://example.test");
      expect(searchParams.get("cursor")).toBe("new-next");
      return success(page("current next", null));
    });
  const { result } = renderHook(() => ({
    infinite: useReportsTransactionsInfinite(transactionParams),
    update: useUpdateAccount(),
  }), { wrapper });
  await waitFor(() => expect(result.current.infinite.hasNextPage).toBe(true));
  const savedNextPage = result.current.infinite.fetchNextPage;

  await act(async () => { await result.current.update.mutateAsync({ id: account.id, data: { isPrivate: true } }); });
  await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
  const refreshSignal = fetchReport.mock.calls[1][1]?.signal;
  await act(async () => {
    expect(await savedNextPage({ cancelRefetch: true })).toBeUndefined();
  });
  expect(fetchReport).toHaveBeenCalledTimes(2);
  expect(refreshSignal?.aborted).toBe(false);
  expect(result.current.infinite.data).toBeUndefined();

  await act(async () => refresh.resolve(success(page("current first", "new-next"))));
  await waitFor(() => expect(result.current.infinite.data?.pages[0].items[0].name).toBe("current first"));
  await act(async () => {
    const paged = await savedNextPage();
    expect(paged?.data?.pages.map(entry => entry.items[0].name)).toEqual(["current first", "current next"]);
  });
  expect(fetchReport).toHaveBeenCalledTimes(3);
});

it.each(["previous-next", null])(
  "cannot use a saved pagination callback to revive refused report pages with previous cursor %s",
  async lastCursor => {
    const { client, wrapper } = createReportClient();
    const params = { ...transactionParams, timezone: "Africa/Lusaka" };
    fetchReport.mockImplementationOnce(async () => success(page("old first", lastCursor)))
      .mockImplementationOnce(async () => Response.json({
        success: false, error: { code: "FORBIDDEN", message: "Report access changed" },
      }, { status: 403 }));
    const { result } = renderHook(() => useReportsTransactionsInfinite(transactionParams), { wrapper });
    await waitFor(() => expect(result.current.data?.pages[0].items[0].name).toBe("old first"));
    const savedNextPage = result.current.fetchNextPage;

    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" }));
    await act(async () => {
      expect(await savedNextPage()).toBeUndefined();
    });
    expect(fetchReport).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(reportKeys.transactionsInfinite(params))?.status).toBe("error");
    expect(result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.hasNextPage).toBe(false);
  },
);

it.each(["hook", "next-page result", "refetch result"] as const)(
  "keeps a 403 when a saved %s is checked for leaked pagination and observer promises",
  async source => {
    const { client, wrapper } = createReportClient();
    const key = reportKeys.transactionsInfinite({ ...transactionParams, timezone: "Africa/Lusaka" });
    let refused = false;
    fetchReport.mockImplementation(async input => {
      if (refused) {
        return Response.json({ success: false, error: { code: "FORBIDDEN", message: "Access changed" } }, { status: 403 });
      }
      const cursor = new URL(String(input), "https://example.test").searchParams.get("cursor");
      return success(cursor ? page("prior next", null) : page("prior first", source === "next-page result" ? "next" : null));
    });
    const { result } = renderHook(() => useReportsTransactionsInfinite(transactionParams), { wrapper });
    await waitFor(() => expect(result.current.data?.pages[0].items[0].name).toBe("prior first"));
    let saved: unknown = result.current;
    await act(async () => {
      if (source === "next-page result") saved = await result.current.fetchNextPage();
      if (source === "refetch result") saved = await result.current.refetch();
    });
    if (source === "next-page result") {
      expect(saved).toMatchObject({ data: { pages: [{ items: [{ name: "prior first" }] }, { items: [{ name: "prior next" }] }] } });
    }

    refused = true;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" }));
    const requestsBefore = fetchReport.mock.calls.length;
    const surface = saved && typeof saved === "object" ? saved : {};
    const previous: unknown = Reflect.get(surface, "fetchPreviousPage");
    const next: unknown = Reflect.get(surface, "fetchNextPage");
    await act(async () => {
      if (typeof previous === "function") await previous();
      if (source !== "hook" && typeof next === "function") await next();
    });

    expect(fetchReport).toHaveBeenCalledTimes(requestsBefore);
    expect(client.getQueryState(key)?.status).toBe("error");
    expect(result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(result.current.data).toBeUndefined();
    expect(surface).not.toHaveProperty("fetchPreviousPage");
    expect(surface).not.toHaveProperty("promise");
    if (source !== "hook") {
      expect(surface).not.toHaveProperty("fetchNextPage");
      expect(surface).not.toHaveProperty("refetch");
    }
  },
);

it("refreshes through a saved retry without returning the raw observer result or cached rows", async () => {
  const { wrapper } = createReportClient();
  fetchReport.mockImplementationOnce(async () => success(page("prior first", null)))
    .mockImplementationOnce(async () => Response.json({
      success: false, error: { code: "FORBIDDEN", message: "Access changed" },
    }, { status: 403 }))
    .mockImplementationOnce(async () => success(page("current first", null)));
  const { result } = renderHook(() => useReportsTransactionsInfinite(transactionParams), { wrapper });
  await waitFor(() => expect(result.current.data?.pages[0].items[0].name).toBe("prior first"));
  const retry = result.current.refetch;

  let outcome: unknown;
  await act(async () => { outcome = await retry(); });
  await waitFor(() => expect(result.current.error).toMatchObject({ status: 403, code: "FORBIDDEN" }));
  expect(result.current.data).toBeUndefined();
  expect(outcome).toBeUndefined();

  await act(async () => { outcome = await retry(); });
  await waitFor(() => expect(result.current.data?.pages[0].items[0].name).toBe("current first"));
  expect(outcome).toBeUndefined();
  expect(fetchReport).toHaveBeenCalledTimes(3);
});

it.each(["focus", "reconnect"] as const)(
  "restarts each shared Sankey key once per %s and keeps refreshing after one observer unmounts",
  async event => {
    const { wrapper } = createReportClient();
    const oldRead = Promise.withResolvers<Response>();
    const freshRead = Promise.withResolvers<Response>();
    fetchReport.mockImplementationOnce(() => oldRead.promise)
      .mockImplementationOnce(() => freshRead.promise)
      .mockImplementationOnce(async () => success(graph("after unmount")));
    const first = renderHook(() => useReportsSankey(sankeyParams), { wrapper });
    const second = renderHook(() => useReportsSankey(sankeyParams), { wrapper });
    await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
    const oldSignal = fetchReport.mock.calls[0][1]?.signal;
    const revalidate = () => {
      if (event === "focus") {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      } else {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
    };

    act(revalidate);
    await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
    expect(oldSignal?.aborted).toBe(true);
    expect(fetchReport.mock.calls[1][1]?.signal?.aborted).toBe(false);
    await act(async () => freshRead.resolve(success(graph("shared current graph"))));
    await waitFor(() => {
      expect(first.result.current.data?.sankey.nodes[0].label).toBe("shared current graph");
      expect(second.result.current.data?.sankey.nodes[0].label).toBe("shared current graph");
    });

    first.unmount();
    act(revalidate);
    await waitFor(() => expect(second.result.current.data?.sankey.nodes[0].label).toBe("after unmount"));
    expect(fetchReport).toHaveBeenCalledTimes(3);
    await act(async () => oldRead.resolve(success(graph("old graph"))));
    expect(second.result.current.data?.sankey.nodes[0].label).toBe("after unmount");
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
