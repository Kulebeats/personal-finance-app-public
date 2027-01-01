/**
 * @vitest-environment jsdom
 *
 * R11 / ORG-010: the saved default Transactions preset is applied when the
 * page opens with no filters and by reset; presets can be saved and deleted
 * from the filter UI with labelled, keyboard-reachable controls; a deleted
 * default stops applying. Requests go through the real hooks to a stubbed
 * fetch that answers like the server's /api/filter-presets routes.
 */
import { useEffect, type ReactNode } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { FilterPresetSelector } from "../components/FilterPresetSelector";
import { TransactionSearch } from "../components/TransactionSearch";
import { transactionFiltersToPreset } from "../filterPresetFilters";
import { filterPresetKeys, useDefaultFilterPreset, type FilterPreset } from "../hooks/useFilterPresets";
import { useTransactionFiltersWithPresets } from "../hooks/useTransactionFiltersWithPresets";
import { defaultFilters } from "../types";

vi.mock("@/hooks/use-settings", () => ({ useProfile: () => ({ data: { id: "user-1" } }) }));

const preset = (overrides: Partial<FilterPreset>): FilterPreset => ({
  id: "p1", householdId: "h1", userId: "user-1", name: "Groceries", context: "transactions",
  filters: { categoryId: "cat-1", type: "expense", startDate: "2026-11-01", tagIds: ["tag-1"] },
  isDefault: true, isShared: false, createdAt: "2026-11-17T00:00:00Z", updatedAt: "2026-11-17T00:00:00Z",
  ...overrides,
});

interface ServerState {
  presets: FilterPreset[];
  calls: Array<{ method: string; url: string; body: unknown }>;
  defaultRead?: () => Response | Promise<Response>;
}
let server: ServerState;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubServer() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/csrf-token")) return json({ csrfToken: "test-csrf" });
    server.calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "GET" && url === "/api/filter-presets/default/transactions") {
      if (server.defaultRead) return server.defaultRead();
      return json({ success: true, data: server.presets.find(p => p.isDefault && p.userId === "user-1") ?? null });
    }
    if (method === "GET" && url === "/api/filter-presets?context=transactions") {
      return json({ success: true, data: server.presets });
    }
    if (method === "POST" && url === "/api/filter-presets") {
      return json({ success: true, data: preset({ id: "p-new", ...JSON.parse(String(init?.body)) }) }, 201);
    }
    if (method === "DELETE" && url.startsWith("/api/filter-presets/")) {
      server.presets = server.presets.filter(p => url !== `/api/filter-presets/${p.id}`);
      return new Response(null, { status: 204 });
    }
    return json({ success: false, error: { code: "NOT_FOUND", message: "Not found" } }, 404);
  }));
}

const SEARCH_DEBOUNCE_MS = 300;

interface HarnessOptions {
  withSearch?: boolean;
  onDefaultSettled?: (preset: FilterPreset) => void;
}

function Harness({ withSearch, onDefaultSettled }: HarnessOptions) {
  const { filters, setFilters, resetFilters, applyFilters, onSearchEdit } = useTransactionFiltersWithPresets();
  const { data: defaultPreset, isSuccess } = useDefaultFilterPreset("transactions");
  useEffect(() => {
    // This runs after the default-application effect registered in the same component.
    if (isSuccess && defaultPreset) onDefaultSettled?.(defaultPreset);
  }, [isSuccess, defaultPreset, onDefaultSettled]);

  return <>
    {withSearch && (
      <TransactionSearch
        value={filters.search}
        onChange={(search) => setFilters({ search })}
        onSearchEdit={onSearchEdit}
        debounceMs={SEARCH_DEBOUNCE_MS}
      />
    )}
    <FilterPresetSelector context="transactions" currentFilters={filters} onSelectPreset={applyFilters} />
    <button type="button" onClick={resetFilters}>Reset filters</button>
    <output aria-label="Default preset">{isSuccess ? defaultPreset?.name ?? "none" : "loading"}</output>
  </>;
}

function renderAt(path: string, options: HarnessOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const location = memoryLocation({ path, record: true });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}><Router hook={location.hook} searchHook={location.searchHook}>{children}</Router></QueryClientProvider>
  );
  render(<Harness {...options} />, { wrapper });
  const query = () => Object.fromEntries(new URLSearchParams(location.history!.at(-1)!.split("?")[1] ?? ""));
  return { location, query, queryClient };
}

const DEFAULT_QUERY = { categoryId: "cat-1", tags: "tag-1", from: "2026-11-01", type: "expense" };
const DEFAULT_KEY = filterPresetKeys.default("transactions");

function deferViewerDefault() {
  const viewerDefault = preset({});
  const pending = Promise.withResolvers<Response>();
  const onDefaultSettled = vi.fn();
  server.defaultRead = () => pending.promise;
  return {
    onDefaultSettled,
    async deliver() {
      await act(async () => { pending.resolve(json({ success: true, data: viewerDefault })); });
      await waitFor(() => expect(onDefaultSettled).toHaveBeenCalledExactlyOnceWith(viewerDefault));
    },
  };
}
const openMenuItem = async (user: ReturnType<typeof userEvent.setup>, name: string | RegExp) => {
  await user.click(screen.getByRole("button", { name: "Filter presets" }));
  await user.click(await screen.findByRole("menuitem", { name }));
};

describe("Transactions filter presets (R11)", () => {
  beforeEach(() => {
    clearCsrfToken();
    server = { presets: [preset({})], calls: [] };
    stubServer();
  });
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("applies the default preset when the page opens with no filters, and reset returns to it", async () => {
    const { location, query } = renderAt("/transactions", { withSearch: true });
    await waitFor(() => expect(query()).toEqual(DEFAULT_QUERY));

    act(() => location.navigate("/transactions?q=coffee", { replace: true }));
    await waitFor(() => expect(query()).toEqual({ q: "coffee" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(query()).toEqual(DEFAULT_QUERY);
  });

  it("keeps a deep link's filters, and applying a preset replaces them all", async () => {
    const user = userEvent.setup();
    const { query } = renderAt("/transactions?accountId=acc-9&q=coffee");
    await screen.findByText("Groceries", { selector: "output" });
    expect(query()).toEqual({ accountId: "acc-9", q: "coffee" });

    await openMenuItem(user, /^Groceries/);
    expect(query()).toEqual(DEFAULT_QUERY);
  });

  it("keeps an explicitly selected unfiltered preset when the first saved default arrives late", async () => {
    server.presets.push(preset({
      id: "p2", name: "All transactions", filters: transactionFiltersToPreset(defaultFilters), isDefault: false,
    }));
    const deferred = deferViewerDefault();
    const user = userEvent.setup();
    const { query, queryClient } = renderAt("/transactions?accountId=acc-9&q=coffee", {
      onDefaultSettled: deferred.onDefaultSettled,
    });
    await waitFor(() => expect(queryClient.getQueryState(filterPresetKeys.list("transactions"))).toMatchObject({
      status: "success", fetchStatus: "idle",
    }));
    expect(query()).toEqual({ accountId: "acc-9", q: "coffee" });

    await openMenuItem(user, "All transactions");
    await waitFor(() => expect(query()).toEqual({}));
    expect(queryClient.getQueryState(DEFAULT_KEY)).toMatchObject({ status: "pending", fetchStatus: "fetching" });
    expect(deferred.onDefaultSettled).not.toHaveBeenCalled();

    await deferred.deliver();
    expect(query()).toEqual({});
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(query()).toEqual(DEFAULT_QUERY));
  });

  it("keeps the last search cleared when the first saved default arrives late", async () => {
    const deferred = deferViewerDefault();
    const user = userEvent.setup();
    const { query, queryClient } = renderAt("/transactions?q=coffee", {
      withSearch: true, onDefaultSettled: deferred.onDefaultSettled,
    });
    await waitFor(() => expect(queryClient.getQueryState(DEFAULT_KEY)).toMatchObject({
      status: "pending", fetchStatus: "fetching",
    }));
    const search = screen.getByRole("textbox", { name: "Search transactions" });
    expect(search).toHaveValue("coffee");
    expect(query()).toEqual({ q: "coffee" });

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(query()).toEqual({}));
    expect(search).toHaveValue("");
    expect(queryClient.getQueryState(DEFAULT_KEY)).toMatchObject({ status: "pending", fetchStatus: "fetching" });
    expect(deferred.onDefaultSettled).not.toHaveBeenCalled();

    await deferred.deliver();
    expect(query()).toEqual({});
    expect(search).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(query()).toEqual(DEFAULT_QUERY));
  });

  it("preserves a new search draft when the first default settles before the debounce", async () => {
    const saved = preset({ filters: { search: "saved groceries", type: "expense" } });
    const pending = Promise.withResolvers<Response>();
    const onDefaultSettled = vi.fn();
    server.defaultRead = () => pending.promise;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { query, queryClient } = renderAt("/transactions", { withSearch: true, onDefaultSettled });
      const search = screen.getByRole("textbox", { name: "Search transactions" });
      expect(search).toHaveValue("");
      expect(queryClient.getQueryState(DEFAULT_KEY)).toMatchObject({ status: "pending", fetchStatus: "fetching" });

      fireEvent.change(search, { target: { value: "coffee" } });
      expect(search).toHaveValue("coffee");
      expect(query()).toEqual({});
      expect(onDefaultSettled).not.toHaveBeenCalled();

      await act(async () => {
        pending.resolve(json({ success: true, data: saved }));
        await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS - 1);
      });
      expect(onDefaultSettled).toHaveBeenCalledExactlyOnceWith(saved);
      expect(query()).toEqual({});
      expect(search).toHaveValue("coffee");

      await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS); });
      expect(query()).toEqual({ q: "coffee" });
      expect(search).toHaveValue("coffee");

      fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
      expect(query()).toEqual({ q: "saved groceries", type: "expense" });
      expect(search).toHaveValue("saved groceries");
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("rejects an owned preset marked non-default for both initial load and Reset", async () => {
    const resetError = vi.spyOn(toast, "error").mockImplementation(() => "");
    const user = userEvent.setup();
    server.defaultRead = () => json({ success: true, data: preset({ isDefault: false }) });
    const { location, query, queryClient } = renderAt("/transactions");
    await waitFor(() => {
      expect(queryClient.getQueryState(filterPresetKeys.default("transactions"))?.status).toBe("error");
    });
    expect(query()).toEqual({});

    act(() => location.navigate("/transactions?q=coffee", { replace: true }));
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(query()).toEqual({ q: "coffee" });
    expect(resetError).toHaveBeenCalledWith("Could not reset filters", expect.objectContaining({
      description: expect.stringContaining("Your filters are unchanged."),
    }));
  });

  it("keeps current filters through an unavailable default lookup and resets only on a new click", async () => {
    const resetError = vi.spyOn(toast, "error").mockImplementation(() => "");
    const user = userEvent.setup();
    const { location, query, queryClient } = renderAt("/transactions");
    await waitFor(() => expect(query()).toEqual(DEFAULT_QUERY));
    act(() => location.navigate("/transactions?q=coffee", { replace: true }));

    const defaultKey = filterPresetKeys.default("transactions");
    const resumed = Promise.withResolvers<Response>();
    server.defaultRead = () => resumed.promise;
    act(() => {
      onlineManager.setOnline(false);
      void queryClient.invalidateQueries({ queryKey: defaultKey, exact: true });
    });
    await waitFor(() => expect(queryClient.getQueryState(defaultKey)?.fetchStatus).toBe("paused"));
    const reset = screen.getByRole("button", { name: "Reset filters" });
    await user.click(reset);
    expect(query()).toEqual({ q: "coffee" });
    expect(resetError).toHaveBeenCalledWith("Could not reset filters", expect.objectContaining({
      description: expect.stringContaining("Your filters are unchanged."),
    }));

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(queryClient.getQueryState(defaultKey)?.fetchStatus).toBe("fetching"));
    await user.click(reset);
    expect(query()).toEqual({ q: "coffee" });
    resumed.resolve(json({ success: true, data: null }));
    await screen.findByText("none", { selector: "output" });
    expect(query()).toEqual({ q: "coffee" });
    await user.click(reset);
    expect(query()).toEqual({});
  });

  it("saves the current filters as a named default preset, with dates as YYYY-MM-DD", async () => {
    server.presets = [];
    const user = userEvent.setup();
    renderAt("/transactions?categoryId=cat-2&from=2026-10-05&reviewed=unreviewed");
    await screen.findByText("none", { selector: "output" });

    await openMenuItem(user, "Save current filters");
    const dialog = await screen.findByRole("dialog", { name: "Save Filter Preset" });
    await user.type(within(dialog).getByLabelText("Preset Name"), "  Unreviewed food  ");
    await user.click(within(dialog).getByRole("checkbox", { name: "Set as default preset" }));
    await user.click(within(dialog).getByRole("button", { name: "Save Preset" }));

    await waitFor(() => expect(server.calls.filter(c => c.method === "POST")).toHaveLength(1));
    expect(server.calls.find(c => c.method === "POST")!.body).toEqual({
      name: "Unreviewed food", context: "transactions", isDefault: true, isShared: false,
      filters: {
        search: "", accountId: null, categoryId: "cat-2", tagIds: [], startDate: "2026-10-05", endDate: null,
        amountMin: null, amountMax: null, type: "all", reviewed: "unreviewed", owner: "all",
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("deletes your own preset from Manage presets with the keyboard; the deleted default stops applying", async () => {
    server.presets = [preset({}), preset({ id: "p2", userId: "user-2", name: "Shared view", isDefault: false, isShared: true })];
    const user = userEvent.setup();
    const { query } = renderAt("/transactions");
    await waitFor(() => expect(query()).toEqual(DEFAULT_QUERY));

    await openMenuItem(user, "Manage presets");
    const dialog = await screen.findByRole("dialog", { name: "Manage Filter Presets" });
    expect(within(dialog).queryByRole("button", { name: "Delete preset Shared view" })).toBeNull();
    const deleteButton = within(dialog).getByRole("button", { name: "Delete preset Groceries" });
    for (let presses = 0; presses < 10 && document.activeElement !== deleteButton; presses++) await user.tab();
    expect(deleteButton).toHaveFocus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(server.calls).toContainEqual({ method: "DELETE", url: "/api/filter-presets/p1", body: undefined }));
    await screen.findByText("none", { selector: "output" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(query()).toEqual({});
  });
});
