import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import RecurringExpensesWidget from "../RecurringExpensesWidget";
import { useUpcomingBills } from "@/hooks/useRecurring";

const settings = vi.hoisted(() => ({ currency: "ZMW" }));

vi.mock("@/hooks/useRecurring", () => ({
  useUpcomingBills: vi.fn(),
}));

vi.mock("@/contexts/SettingsContext", async () => {
  const { formatCurrency } = await import("@/lib/format");
  return { useFormatters: () => ({ formatCurrency, currency: settings.currency }) };
});

const mockedUseUpcomingBills = vi.mocked(useUpcomingBills);

function renderAt(initialPath: string, client?: QueryClient) {
  const { hook, searchHook, history } = memoryLocation({
    path: initialPath,
    record: true,
  });
  const widget = (
    <Router hook={hook} searchHook={searchHook}>
      <RecurringExpensesWidget />
    </Router>
  );
  render(client ? <QueryClientProvider client={client}>{widget}</QueryClientProvider> : widget);
  return { history: history! };
}

afterEach(() => {
  cleanup();
  settings.currency = "ZMW";
  mockedUseUpcomingBills.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RecurringExpensesWidget", () => {
  const bill = {
    id: "rec-1",
    name: "Netflix",
    amount: { amount: "15.99", currency: "USD" },
    nextDueDate: "2026-12-01",
  };

  it("navigates to the recurring rule deep link when an upcoming bill row is clicked (audit v2 P2)", () => {
    mockedUseUpcomingBills.mockReturnValue({
      data: [bill],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useUpcomingBills>);

    const { history } = renderAt("/");

    const row = screen.getByRole("button", { name: /netflix/i });
    fireEvent.click(row);

    expect(history[history.length - 1]).toBe("/recurring?ruleId=rec-1");
  });

  it("is keyboard accessible", () => {
    mockedUseUpcomingBills.mockReturnValue({
      data: [bill],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useUpcomingBills>);

    renderAt("/");

    const row = screen.getByRole("button", { name: /netflix/i });
    expect(row.tagName).toBe("BUTTON");
  });

  it.each([
    { name: "an absent list", data: null },
    { name: "a malformed bill", data: [{ ...bill, amount: { amount: "invalid", currency: "ZMW" } }] },
  ])("offers retry for a settled response with $name", ({ data }) => {
    const refetch = vi.fn();
    mockedUseUpcomingBills.mockReturnValue({
      data,
      isLoading: false,
      isPending: false,
      fetchStatus: "idle",
      error: null,
      refetch,
    } as unknown as ReturnType<typeof useUpcomingBills>);
    renderAt("/");
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load upcoming bills");
    expect(screen.queryByText("No upcoming bills")).not.toBeInTheDocument();
    expect(screen.queryByText("Total upcoming (7 days)")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps native bill rows and waits for a confirmed household currency before showing a total", () => {
    settings.currency = "";
    const refetch = vi.fn();
    mockedUseUpcomingBills.mockReturnValue({
      data: [
        bill,
        { ...bill, id: "local", name: "Local bill", amount: { amount: "25.00", currency: "ZMW" } },
      ],
      isLoading: false,
      error: null,
      refetch,
    } as unknown as ReturnType<typeof useUpcomingBills>);
    const view = render(<RecurringExpensesWidget />);
    const foreign = screen.getByRole("button", { name: /netflix/i });
    const local = screen.getByRole("button", { name: /local bill/i });
    expect(within(foreign).getByText("$15.99", { exact: true })).toBeVisible();
    expect(within(local).getByText("K25.00", { exact: true })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Total unavailable until the household currency is known.");
    expect(screen.queryByText("Total upcoming (7 days)")).not.toBeInTheDocument();
    expect(screen.queryByText("0.00", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText(/not included/)).not.toBeInTheDocument();

    settings.currency = "ZMW";
    view.rerender(<RecurringExpensesWidget />);
    expect(screen.getByRole("button", { name: /netflix/i })).toBe(foreign);
    expect(screen.getByRole("button", { name: /local bill/i })).toBe(local);
    expect(screen.queryByText(/total unavailable/i)).not.toBeInTheDocument();
    const total = screen.getByText("Total upcoming (7 days)").parentElement!;
    expect(within(total).getByText("K25.00", { exact: true })).toBeVisible();
    expect(screen.getByText(/1 bill is not included.*ZMW/)).toBeVisible();
    expect(refetch).not.toHaveBeenCalled();
  });

  it.each(["America/New_York", "Asia/Tokyo"])("displays the wire date and native bill amounts in a %s browser", browserZone => {
    const nativeDateFormat = Date.prototype.toLocaleDateString;
    vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (this: Date, locales, options) {
      return nativeDateFormat.call(this, locales, { ...options, timeZone: options?.timeZone ?? browserZone });
    });
    mockedUseUpcomingBills.mockReturnValue({
      data: [
        bill,
        { ...bill, id: "local", name: "Local bill", amount: { amount: "25.00", currency: "ZMW" } },
        { ...bill, id: "unknown", name: "Unrecorded unit", amount: { amount: "45.50", currency: null } },
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useUpcomingBills>);

    renderAt("/");
    const foreign = screen.getByRole("button", { name: /netflix/i });
    expect(within(foreign).getByText("Dec 1")).toBeInTheDocument();
    expect(within(foreign).getByText("$15.99", { exact: true })).toBeInTheDocument();
    const unknown = screen.getByRole("button", { name: /unrecorded unit/i });
    expect(within(unknown).getByText("45.50", { exact: true })).toBeInTheDocument();
    const total = screen.getByText("Total upcoming (7 days)").parentElement!;
    expect(within(total).getByText("K25.00", { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/2 bills are not included.*ZMW/)).toBeInTheDocument();
  });

  it("withholds the empty state and zero total until a paused first GET confirms the list", async () => {
    const original = await vi.importActual<typeof import("@/hooks/useRecurring")>("@/hooks/useRecurring");
    mockedUseUpcomingBills.mockImplementation(original.useUpcomingBills);
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetch);
    const wasOnline = onlineManager.isOnline();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    onlineManager.setOnline(false);
    try {
      renderAt("/", client);
      expect(await screen.findByRole("status")).toHaveTextContent(/connect to the internet/i);
      expect(screen.queryByText("No upcoming bills")).not.toBeInTheDocument();
      expect(screen.queryByText("Total upcoming (7 days)")).not.toBeInTheDocument();
      expect(fetch).not.toHaveBeenCalled();

      await act(async () => { onlineManager.setOnline(true); });
      await waitFor(() => expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "/api/recurring/upcoming?days=7", expect.any(Object),
      ));
      expect(screen.queryByText("No upcoming bills")).not.toBeInTheDocument();
      expect(screen.queryByText("Total upcoming (7 days)")).not.toBeInTheDocument();
      await act(async () => { pending.resolve(Response.json({ success: true, data: [] })); });
      expect(await screen.findByText("No upcoming bills")).toBeInTheDocument();
      expect(screen.getByText("K0.00")).toBeInTheDocument();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      client.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  it.each([503, 403])("keeps confirmed bills until a resumed refresh fails with %s, then withholds them through Retry", async status => {
    const original = await vi.importActual<typeof import("@/hooks/useRecurring")>("@/hooks/useRecurring");
    mockedUseUpcomingBills.mockImplementation(original.useUpcomingBills);
    const resumed = Promise.withResolvers<Response>();
    const retried = Promise.withResolvers<Response>();
    const fetch = vi.fn().mockReturnValueOnce(resumed.promise).mockReturnValueOnce(retried.promise);
    vi.stubGlobal("fetch", fetch);
    const wasOnline = onlineManager.isOnline();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = original.recurringKeys.upcoming(7);
    client.setQueryData(queryKey, [{ ...bill, amount: { amount: "15.99", currency: "ZMW" } }]);
    onlineManager.setOnline(true);
    const expectNoBills = () => {
      expect(screen.queryByRole("button", { name: /netflix/i })).not.toBeInTheDocument();
      expect(screen.queryByText("No upcoming bills")).not.toBeInTheDocument();
      expect(screen.queryByText("Total upcoming (7 days)")).not.toBeInTheDocument();
    };
    const expectSavedBills = () => {
      const row = screen.getByRole("button", { name: /netflix/i });
      expect(row).toBeVisible();
      expect(within(row).getByText("K15.99", { exact: true })).toBeVisible();
      const total = screen.getByText("Total upcoming (7 days)").parentElement!;
      expect(within(total).getByText("K15.99", { exact: true })).toBeVisible();
    };

    try {
      renderAt("/", client);
      expectSavedBills();
      expect(fetch).not.toHaveBeenCalled();

      act(() => {
        onlineManager.setOnline(false);
        void client.invalidateQueries({ queryKey, exact: true });
      });
      expect(await screen.findByRole("status")).toHaveTextContent(/offline.*last saved/i);
      expectSavedBills();
      expect(client.getQueryData(queryKey)).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();

      await act(async () => { onlineManager.setOnline(true); });
      await waitFor(() => expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "/api/recurring/upcoming?days=7", expect.any(Object),
      ));
      expectSavedBills();

      await act(async () => {
        const code = status === 403 ? "FORBIDDEN" : "UNAVAILABLE";
        resumed.resolve(Response.json({ error: { code } }, { status }));
      });
      expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load upcoming bills");
      expectNoBills();
      expect(client.getQueryData(queryKey)).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole("status")).toHaveTextContent(/loading upcoming bills/i);
      expectNoBills();
      await act(async () => {
        retried.resolve(Response.json({
          success: true,
          data: [{ ...bill, id: "local", name: "Current bill", amount: { amount: "25.00", currency: "ZMW" } }],
        }));
      });
      expect(await screen.findByRole("button", { name: /current bill/i })).toBeVisible();
      expect(screen.queryByRole("button", { name: /netflix/i })).not.toBeInTheDocument();
      const total = screen.getByText("Total upcoming (7 days)").parentElement!;
      expect(within(total).getByText("K25.00", { exact: true })).toBeVisible();
      expect(fetch.mock.calls.map(([path]) => path)).toEqual([
        "/api/recurring/upcoming?days=7",
        "/api/recurring/upcoming?days=7",
      ]);
    } finally {
      cleanup();
      client.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  it("keeps confirmed rows in place during an online refetch and then shows the changed result", async () => {
    const original = await vi.importActual<typeof import("@/hooks/useRecurring")>("@/hooks/useRecurring");
    mockedUseUpcomingBills.mockImplementation(original.useUpcomingBills);
    const refreshed = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => refreshed.promise);
    vi.stubGlobal("fetch", fetch);
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = original.recurringKeys.upcoming(7);
    client.setQueryData(queryKey, [
      { ...bill, amount: { amount: "15.99", currency: "ZMW" } },
      { ...bill, id: "excluded", name: "USD bill" },
    ]);
    try {
      renderAt("/", client);
      const row = screen.getByRole("button", { name: /netflix/i });
      const total = screen.getByText("Total upcoming (7 days)").parentElement!;
      expect(screen.getByText(/1 bill is not included/)).toBeVisible();
      act(() => { void client.refetchQueries({ queryKey, exact: true }); });
      await waitFor(() => expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "/api/recurring/upcoming?days=7", expect.any(Object),
      ));
      expect(screen.getByRole("button", { name: /netflix/i })).toBe(row);
      expect(within(row).getByText("K15.99", { exact: true })).toBeVisible();
      expect(within(total).getByText("K15.99", { exact: true })).toBeVisible();
      expect(screen.getByText(/1 bill is not included/)).toBeVisible();

      await act(async () => {
        refreshed.resolve(Response.json({
          success: true,
          data: [{ ...bill, id: "changed", name: "Changed bill", amount: { amount: "36.50", currency: "ZMW" } }],
        }));
      });
      expect(await screen.findByRole("button", { name: /changed bill/i })).toBeVisible();
      expect(screen.queryByRole("button", { name: /netflix|USD bill/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/not included/)).not.toBeInTheDocument();
      expect(within(total).getByText("K36.50", { exact: true })).toBeVisible();
    } finally {
      cleanup();
      client.clear();
      onlineManager.setOnline(wasOnline);
    }
  });
});
