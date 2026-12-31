/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, Route, Router, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedViewFilter } from "@shared/saved-views";
import { savedViewUrl } from "@/features/settings/saved-views/savedViewUrl";
import Transactions from "@/pages/Transactions";
import type { FilterPreset } from "../hooks/useFilterPresets";

const observeDefault = vi.hoisted(() => vi.fn());
vi.mock("@/features/transactions/hooks/useFilterPresets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useFilterPresets")>();
  const { useEffect } = await import("react");
  return {
    ...actual,
    useDefaultFilterPreset(context: string) {
      const read = actual.useDefaultFilterPreset(context);
      const confirmed = read.isSuccess ? read.data : undefined;
      useEffect(() => {
        if (!confirmed) return;
        // Record after the page's default-application effect in this same commit.
        queueMicrotask(() => observeDefault(context, confirmed));
      }, [context, confirmed]);
      return read;
    },
  };
});

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/import/ImportWizardContext", () => ({ useImportWizard: () => ({ openWizard: vi.fn() }) }));
vi.mock("@/hooks/use-settings", () => ({ useProfile: () => ({ data: { id: "user-1" } }) }));
vi.mock("@/pages/Transactions/TransactionsModals", () => ({ TransactionsModals: () => null }));
vi.mock("@/pages/Transactions/TransactionsHeader", () => ({
  TransactionsHeader: ({ activeFilterCount, resetFilters }: { activeFilterCount: number; resetFilters: () => void }) => <>
    <output aria-label="Active transaction filters">{activeFilterCount}</output>
    <button type="button" onClick={resetFilters}>Reset filters</button>
  </>,
}));

const DEFAULT_PRESET_PATH = "/api/filter-presets/default/transactions";
const VIEWER_DEFAULT: FilterPreset = {
  id: "preset-1",
  householdId: "household-1",
  userId: "user-1",
  name: "My groceries",
  context: "transactions",
  filters: { type: "expense", search: "groceries" },
  isDefault: true,
  isShared: false,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};
const DEFAULT_LIST_PARAMS = { limit: "50", type: "expense", search: "groceries" };
const ZERO = { amount: "0.00", currency: "ZMW" };
const json = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const defaultResponse = () => json({ success: true, data: VIEWER_DEFAULT });

function stubServer() {
  const paths: string[] = [];
  const listParams: Record<string, string>[] = [];
  const firstDefault = Promise.withResolvers<Response>();
  const defaultRead = vi.fn().mockReturnValueOnce(firstDefault.promise).mockImplementation(defaultResponse);

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method !== "GET") throw new Error("Unexpected write in shared-view Apply test");
    paths.push(url.pathname);
    if (url.pathname === DEFAULT_PRESET_PATH) return defaultRead();
    if (url.pathname === "/api/transactions") {
      listParams.push(Object.fromEntries(url.searchParams));
      return json({
        success: true,
        data: [],
        pagination: { limit: 50, offset: 0, count: 0, totalCount: 0, total: 0, page: 1, pageSize: 0, hasNext: false, hasPrev: false },
      });
    }
    if (url.pathname === "/api/transactions/summary") {
      return json({ success: true, data: { totalIncome: ZERO, totalExpenses: ZERO, netFlow: ZERO, transactionCount: 0 } });
    }
    throw new Error("Unexpected request in shared-view Apply test");
  }));
  return { paths, listParams, resolveDefault: () => firstDefault.resolve(defaultResponse()) };
}

function mount(path: string, sharedFilter: SavedViewFilter) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false } } });
  const location = memoryLocation({ path, record: true });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <Router hook={location.hook} searchHook={location.searchHook}>
        <Switch>
          <Route path="/settings/members"><Link href={savedViewUrl(sharedFilter)}>Apply shared view</Link></Route>
          <Route path="/transactions"><Transactions /></Route>
        </Switch>
      </Router>
    </QueryClientProvider>,
  );
  return { currentUrl: () => location.history!.at(-1)!, unmount };
}

const cases: {
  name: string;
  filter: SavedViewFilter;
  landing: string;
  activeCount: number;
  listParams: Record<string, string>;
}[] = [
  {
    name: "explicitly unfiltered shared view",
    filter: {},
    landing: "/transactions?sharedView=all",
    activeCount: 0,
    listParams: { limit: "50" },
  },
  {
    name: "narrowing shared view",
    filter: { search: "family", type: "income" },
    landing: "/transactions?q=family&type=income",
    activeCount: 1,
    listParams: { limit: "50", type: "income", search: "family" },
  },
];

describe("Transactions Apply from a named shared view", () => {
  let wasOnline: boolean;
  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    observeDefault.mockClear();
  });
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(wasOnline);
    vi.unstubAllGlobals();
  });

  it.each(cases)("keeps the $name through a late default and a fresh mount, then lets Reset apply the default", async (fixture) => {
    const server = stubServer();
    const user = userEvent.setup();
    const first = mount("/settings/members", fixture.filter);
    await user.click(screen.getByRole("link", { name: "Apply shared view" }));

    await waitFor(() => expect(server.paths).toContain(DEFAULT_PRESET_PATH));
    expect(observeDefault).not.toHaveBeenCalled();
    await waitFor(() => expect(server.listParams).toEqual([fixture.listParams]));
    expect(first.currentUrl()).toBe(fixture.landing);

    await act(async () => { server.resolveDefault(); });
    await waitFor(() => expect(observeDefault).toHaveBeenCalledExactlyOnceWith("transactions", VIEWER_DEFAULT));
    expect(first.currentUrl()).toBe(fixture.landing);
    expect(screen.getByLabelText("Active transaction filters").textContent).toBe(String(fixture.activeCount));
    expect(server.listParams).toEqual([fixture.listParams]);

    const restoredUrl = first.currentUrl();
    first.unmount();
    const restored = mount(restoredUrl, fixture.filter);
    await waitFor(() => expect(observeDefault).toHaveBeenCalledTimes(2));
    expect(observeDefault).toHaveBeenNthCalledWith(2, "transactions", VIEWER_DEFAULT);
    expect(restored.currentUrl()).toBe(fixture.landing);
    expect(screen.getByLabelText("Active transaction filters").textContent).toBe(String(fixture.activeCount));
    await waitFor(() => expect(server.listParams).toEqual([fixture.listParams, fixture.listParams]));
    expect(server.paths.filter(path => path === DEFAULT_PRESET_PATH)).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(server.listParams).toEqual([fixture.listParams, fixture.listParams, DEFAULT_LIST_PARAMS]));
    expect(restored.currentUrl()).toBe("/transactions?q=groceries&type=expense");
    expect(screen.getByLabelText("Active transaction filters").textContent).toBe("1");
  });
});
