import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MutationCache, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { useDashboardWidgets } from "../useDashboardWidgets";
import { useDisplaySettings, useUpdateDisplaySettings } from "../use-settings";

const mocks = vi.hoisted(() => ({ api: vi.fn(), fetch: vi.fn(), success: vi.fn(), error: vi.fn() }));
const privateDiagnostic = "Private dashboard request diagnostic";
vi.mock("@/lib/api", () => ({ apiCall: mocks.api, securityApi: {} }));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: mocks.fetch }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
afterEach(() => { cleanup(); retireOperationLifetime(); vi.useRealTimers(); vi.clearAllMocks(); });

function Harness() {
  const layout = useDashboardWidgets();
  return <>
    {layout.loadError && <p role="alert">{layout.loadError}</p>}
    <p data-testid="state" data-dirty={layout.isDirty}>{layout.isLoading ? "loading" : layout.saveStatus}</p>
    <ul aria-label="Visible dashboard widgets">
      {layout.widgets.filter(widget => widget.enabled).map(widget => <li key={widget.id}>{widget.id}</li>)}
    </ul>
    <button onClick={() => layout.toggleWidget("accounts")}>Toggle account</button>
    <button onClick={() => layout.toggleWidget("goals")}>Toggle goals</button>
    <button onClick={layout.retryLoad}>Retry loading</button>
    <button onClick={layout.retrySave}>Retry saving</button>
  </>;
}
const settings = { userId: "user-a", dashboardWidgets: null, theme: null, currency: null, locale: null, timezone: null, numberFormat: null, dateFormat: null, currencyPosition: null, firstDayOfWeek: null, viewMode: null, createdAt: null, updatedAt: null };
function renderLayout() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
  return client;
}

it("rejects a malformed successful PUT before cache or success toast, then retries the retained layout", async () => {
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ success: true, data: { settings } })));
  mocks.api.mockResolvedValueOnce({ success: true, data: { settings: undefined } }).mockImplementationOnce(async (_url, options) => ({ success: true, data: { settings: { ...settings, ...JSON.parse(options.body) } } }));
  const client = renderLayout();
  await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("idle"));
  vi.useFakeTimers();
  fireEvent.click(screen.getByText("Toggle account"));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.getByTestId("state")).toHaveTextContent("error");
  expect(mocks.success).not.toHaveBeenCalled();
  expect(client.getQueryData(["displaySettings"])).toEqual(settings);
  await act(async () => { fireEvent.click(screen.getByText("Retry saving")); await vi.advanceTimersByTimeAsync(1); });
  expect(screen.getByTestId("state")).toHaveTextContent("saved");
  expect(mocks.api).toHaveBeenCalledTimes(2);
  expect(mocks.success).toHaveBeenCalledTimes(1);
  expect(mocks.success).toHaveBeenCalledWith("Dashboard layout saved");
  client.clear();
});

it("retries an initial GET failure without persisting the visible default layout", async () => {
  mocks.fetch.mockResolvedValueOnce(Response.json({ error: { message: privateDiagnostic } }, { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { settings } })));
  const client = renderLayout();
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/try again|retry|refresh/i);
  expect(alert).not.toHaveTextContent(privateDiagnostic);
  expect(screen.getByTestId("state")).toHaveTextContent("idle");
  vi.useFakeTimers();
  fireEvent.click(screen.getByText("Toggle account"));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(mocks.api).not.toHaveBeenCalled();
  vi.useRealTimers();
  fireEvent.click(screen.getByText("Retry loading"));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(mocks.api).not.toHaveBeenCalled();
  expect(screen.getByTestId("state")).toHaveTextContent("idle");
  client.clear();
});

function hookWrapper(mutationCache?: MutationCache) {
  const client = new QueryClient({ mutationCache, defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}
const recapOnlySettings = { ...settings, dashboardWidgets: { weeklyRecap: { enabled: true, deliveryDay: "Monday" } } };
const displayKey = ["displaySettings"] as const;
const layoutBefore = { widgets: [{ id: "accounts", label: "Accounts", enabled: true }], version: 1 };
const firstLayout = { ...layoutBefore, widgets: [{ ...layoutBefore.widgets[0], enabled: false }] };
const newerLayout = { ...firstLayout, widgets: [{ id: "net-worth", label: "Net Worth", enabled: true }] };
const beforeLayoutSave = {
  ...settings, theme: "light", currency: "ZMW", updatedAt: "2026-12-01T09:00:00.000Z",
  dashboardWidgets: { ...layoutBefore, weeklyRecap: { dayOfWeek: 1 }, futureLayout: { value: "before" } },
};
const acknowledge = (value: unknown) => ({ success: true, data: { settings: value } });
const cachedDashboard = {
  ...beforeLayoutSave,
  dashboardWidgets: {
    ...beforeLayoutSave.dashboardWidgets,
    widgets: [{ id: "net-worth", label: "Net Worth", enabled: true }, { ...firstLayout.widgets[0] }],
  },
};
const updatedDashboard = {
  ...cachedDashboard,
  dashboardWidgets: {
    ...cachedDashboard.dashboardWidgets,
    widgets: [layoutBefore.widgets[0], cachedDashboard.dashboardWidgets.widgets[0]],
  },
};

function visibleWidgetIds() {
  return within(screen.getByRole("list", { name: "Visible dashboard widgets" }))
    .getAllByRole("listitem").map(item => item.textContent);
}

it("merges a held dashboard acknowledgement into the current display row after navigation and a newer settings save", async () => {
  const { client, wrapper } = hookWrapper();
  client.setQueryData(displayKey, beforeLayoutSave);
  const held = Promise.withResolvers<unknown>();
  const afterDisplaySave = {
    ...beforeLayoutSave, theme: "light-gray", currency: "USD", firstDayOfWeek: "Monday",
    updatedAt: "2026-12-01T09:02:00.000Z",
    dashboardWidgets: { ...layoutBefore, weeklyRecap: { dayOfWeek: 3 }, futureLayout: { value: "latest" } },
  };
  mocks.api.mockReturnValueOnce(held.promise).mockResolvedValueOnce(acknowledge(afterDisplaySave));
  const dashboard = renderHook(useUpdateDisplaySettings, { wrapper });
  let layoutSave!: Promise<unknown>;
  act(() => { layoutSave = dashboard.result.current.mutateAsync({ dashboardWidgets: firstLayout }); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  dashboard.unmount();

  const display = renderHook(useUpdateDisplaySettings, { wrapper });
  await act(async () => { await display.result.current.mutateAsync({ theme: "light-gray" }); });
  expect(client.getQueryData(displayKey)).toEqual(afterDisplaySave);
  const delayedResponse = {
    ...beforeLayoutSave, updatedAt: "2026-12-01T09:01:00.000Z",
    dashboardWidgets: { ...beforeLayoutSave.dashboardWidgets, ...firstLayout },
  };
  await act(async () => {
    held.resolve(acknowledge(delayedResponse));
    await expect(layoutSave).resolves.toEqual(delayedResponse);
  });
  expect(client.getQueryData(displayKey)).toEqual({
    ...afterDisplaySave, dashboardWidgets: { ...afterDisplaySave.dashboardWidgets, ...firstLayout },
  });
  client.clear();
});

it.each([false, true])("hydrates a dashboard remount from the completed reconciliation GET (saved layout: %s)", async savedLayout => {
  activateOperationLifetime(createOperationLifetime({ subject: settings.userId }));
  const { client, wrapper } = hookWrapper();
  client.setQueryDefaults(displayKey, { staleTime: Infinity });
  const held = Promise.withResolvers<unknown>();
  const reconcile = Promise.withResolvers<Response>();
  mocks.fetch
    .mockResolvedValueOnce(Response.json(acknowledge(cachedDashboard)))
    .mockResolvedValueOnce(Response.json(acknowledge(cachedDashboard)))
    .mockReturnValueOnce(reconcile.promise);
  mocks.api.mockReturnValueOnce(held.promise);
  const read = renderHook(useDisplaySettings, { wrapper });
  await waitFor(() => expect(read.result.current.data).toEqual(cachedDashboard));
  const original = read.result.current.data;
  const dashboard = renderHook(useUpdateDisplaySettings, { wrapper });
  let save!: Promise<unknown>;
  const { widgets, version } = updatedDashboard.dashboardWidgets;
  act(() => { save = dashboard.result.current.mutateAsync({ dashboardWidgets: { widgets, version } }).catch(error => error); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  dashboard.unmount();

  await act(async () => { await read.result.current.refetch(); });
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(displayKey)).toBe(original);

  await act(async () => {
    held.resolve(acknowledge(updatedDashboard));
    expect(await save).toBeInstanceOf(Error);
  });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(3));
  expect(client.getQueryData(displayKey)).toBe(original);
  expect(mocks.success).not.toHaveBeenCalled();

  render(<Harness />, { wrapper });
  expect(screen.getByTestId("state")).toHaveTextContent("loading");
  const waitingWidgets = visibleWidgetIds();
  expect(waitingWidgets.slice(0, 2)).toEqual(["net-worth", "weekly-recap"]);
  expect(waitingWidgets).not.toContain("accounts");
  expect(waitingWidgets).toContain("goals");
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Toggle goals" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(visibleWidgetIds()).toEqual(waitingWidgets);
  expect(screen.getByTestId("state")).toHaveAttribute("data-dirty", "false");
  expect(mocks.api).toHaveBeenCalledOnce();
  vi.useRealTimers();

  const confirmed = savedLayout ? updatedDashboard : cachedDashboard;
  await act(async () => { reconcile.resolve(Response.json(acknowledge(confirmed))); });
  await waitFor(() => expect(read.result.current.isFetching).toBe(false));
  await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("idle"));
  const confirmedWidgetIds = savedLayout ? ["accounts", ...waitingWidgets] : waitingWidgets;
  expect(visibleWidgetIds()).toEqual(confirmedWidgetIds);
  expect(client.getQueryData(displayKey)).toEqual(confirmed);
  expect(mocks.api).toHaveBeenCalledOnce();

  mocks.api.mockImplementationOnce(async (_path, options: RequestInit) => {
    const { dashboardWidgets } = JSON.parse(String(options.body));
    return acknowledge({ ...confirmed, dashboardWidgets: { ...confirmed.dashboardWidgets, ...dashboardWidgets } });
  });
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Toggle goals" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(mocks.api).toHaveBeenCalledTimes(2);
  const { dashboardWidgets } = JSON.parse(mocks.api.mock.calls[1][1].body);
  expect(dashboardWidgets.version).toBe(1);
  expect(dashboardWidgets.widgets.slice(0, 2)).toEqual(confirmed.dashboardWidgets.widgets);
  expect(dashboardWidgets.widgets).toEqual(expect.arrayContaining([
    { id: "accounts", label: "Accounts", enabled: savedLayout },
    { id: "goals", label: "Goals", enabled: false },
  ]));
  expect(screen.getByTestId("state")).toHaveTextContent("saved");
  client.clear();
});

it("keeps a cached layout read-only through a paused mount and failed read until a retry succeeds", async () => {
  activateOperationLifetime(createOperationLifetime({ subject: settings.userId }));
  const { client, wrapper } = hookWrapper();
  client.setQueryData(displayKey, cachedDashboard);
  const failed = Response.json({ error: { message: privateDiagnostic } }, { status: 503 });
  mocks.fetch.mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(Response.json(acknowledge(updatedDashboard)));
  const wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(false);
  try {
    render(<Harness />, { wrapper });
    expect(client.getQueryState(displayKey)?.fetchStatus).toBe("paused");
    expect(screen.getByTestId("state")).toHaveTextContent("loading");
    const pausedWidgets = visibleWidgetIds();
    expect(pausedWidgets.slice(0, 2)).toEqual(["net-worth", "weekly-recap"]);
    expect(pausedWidgets).not.toContain("accounts");
    fireEvent.click(screen.getByRole("button", { name: "Toggle account" }));
    expect(visibleWidgetIds()).toEqual(pausedWidgets);
    expect(screen.getByTestId("state")).toHaveAttribute("data-dirty", "false");
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.api).not.toHaveBeenCalled();

    await act(async () => { onlineManager.setOnline(true); });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/try again|retry|refresh/i);
    expect(alert).not.toHaveTextContent(privateDiagnostic);
    expect(screen.getByTestId("state")).toHaveTextContent("idle");
    expect(client.getQueryData(displayKey)).toEqual(cachedDashboard);
    expect(visibleWidgetIds()).toEqual(pausedWidgets);
    fireEvent.click(screen.getByRole("button", { name: "Toggle account" }));
    expect(visibleWidgetIds()).toEqual(pausedWidgets);
    expect(screen.getByTestId("state")).toHaveAttribute("data-dirty", "false");
    expect(mocks.api).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
    await waitFor(() => expect(visibleWidgetIds()).toEqual(["accounts", ...pausedWidgets]));
    expect(screen.getByTestId("state")).toHaveTextContent("idle");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.api).not.toHaveBeenCalled();
  } finally {
    cleanup();
    client.clear();
    onlineManager.setOnline(wasOnline);
  }
});

it("ignores a cached layout belonging to a different signed subject", async () => {
  activateOperationLifetime(createOperationLifetime({ subject: settings.userId }));
  const { client, wrapper } = hookWrapper();
  client.setQueryDefaults(displayKey, { staleTime: Infinity });
  client.setQueryData(displayKey, { ...cachedDashboard, userId: "user-b" });
  mocks.fetch.mockResolvedValueOnce(Response.json(acknowledge(cachedDashboard)));

  render(<Harness />, { wrapper });
  expect(visibleWidgetIds()[0]).toBe("weekly-recap");
  expect(visibleWidgetIds()).toContain("accounts");
  expect(screen.getByRole("alert")).toHaveTextContent("Refresh to verify your dashboard layout.");
  fireEvent.click(screen.getByRole("button", { name: "Toggle account" }));
  expect(screen.getByTestId("state")).toHaveAttribute("data-dirty", "false");
  expect(mocks.fetch).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(visibleWidgetIds()[0]).toBe("net-worth");
  expect(visibleWidgetIds()).not.toContain("accounts");
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(mocks.api).not.toHaveBeenCalled();
  client.clear();
});

it.each([false, true])("keeps the newer layout when two acknowledgements arrive (older first: %s)", async olderFirst => {
  const { client, wrapper } = hookWrapper();
  client.setQueryData(displayKey, beforeLayoutSave);
  const older = Promise.withResolvers<unknown>();
  const newer = Promise.withResolvers<unknown>();
  mocks.api.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const first = renderHook(useUpdateDisplaySettings, { wrapper });
  const second = renderHook(useUpdateDisplaySettings, { wrapper });
  let firstSave!: Promise<unknown>;
  let secondSave!: Promise<unknown>;
  act(() => { firstSave = first.result.current.mutateAsync({ dashboardWidgets: firstLayout }); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  act(() => { secondSave = second.result.current.mutateAsync({ dashboardWidgets: newerLayout }); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
  const resolveOlder = async () => {
    older.resolve(acknowledge({ ...beforeLayoutSave, dashboardWidgets: firstLayout }));
    await firstSave;
  };
  const resolveNewer = async () => {
    newer.resolve(acknowledge({ ...beforeLayoutSave, dashboardWidgets: newerLayout }));
    await secondSave;
  };
  await act(olderFirst ? resolveOlder : resolveNewer);
  await act(olderFirst ? resolveNewer : resolveOlder);
  expect(client.getQueryData(displayKey)).toEqual({
    ...beforeLayoutSave, dashboardWidgets: { ...beforeLayoutSave.dashboardWidgets, ...newerLayout },
  });
  client.clear();
});

it.each(["removed", "replaced", "failed GET", "newer layout"] as const)(
  "does not publish a held layout acknowledgement into a %s cache",
  async change => {
    const { client, wrapper } = hookWrapper();
    client.setQueryData(displayKey, beforeLayoutSave);
    const held = Promise.withResolvers<unknown>();
    mocks.api.mockReturnValueOnce(held.promise);
    const { result } = renderHook(useUpdateDisplaySettings, { wrapper });
    let save!: Promise<unknown>;
    act(() => { save = result.current.mutateAsync({ dashboardWidgets: firstLayout }); });
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());

    if (change === "failed GET") {
      mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      renderHook(useDisplaySettings, { wrapper });
      await waitFor(() => expect(client.getQueryState(displayKey)?.status).toBe("error"));
    } else {
      act(() => {
        if (change !== "newer layout") client.removeQueries({ queryKey: displayKey, exact: true });
        if (change === "replaced") client.setQueryData(displayKey, { ...beforeLayoutSave, theme: "dark" });
        if (change === "newer layout") client.setQueryData(displayKey, { ...beforeLayoutSave, dashboardWidgets: newerLayout });
      });
    }
    const current = client.getQueryState(displayKey);
    await act(async () => {
      held.resolve(acknowledge({ ...beforeLayoutSave, dashboardWidgets: firstLayout }));
      await save;
    });
    expect(client.getQueryState(displayKey)).toBe(current);
    client.clear();
  },
);

it.each(["response", "current cache", "response without a cached user"] as const)(
  "rejects a layout acknowledgement when a different user owns the %s",
  async mismatch => {
    const { client, wrapper } = hookWrapper();
    if (mismatch === "response without a cached user") activateOperationLifetime(createOperationLifetime({ subject: "user-a" }));
    else client.setQueryData(displayKey, beforeLayoutSave);
    const held = Promise.withResolvers<unknown>();
    mocks.api.mockReturnValueOnce(held.promise);
    const { result } = renderHook(useUpdateDisplaySettings, { wrapper });
    let save!: Promise<unknown>;
    act(() => { save = result.current.mutateAsync({ dashboardWidgets: firstLayout }).catch(error => error); });
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());

    if (mismatch === "current cache") client.setQueryData(displayKey, { ...beforeLayoutSave, userId: "user-b" });
    const current = client.getQueryState(displayKey);
    await act(async () => {
      held.resolve(acknowledge({
        ...beforeLayoutSave, userId: mismatch === "current cache" ? beforeLayoutSave.userId : "user-b", dashboardWidgets: firstLayout,
      }));
      expect(await save).toBeInstanceOf(Error);
    });
    expect(client.getQueryState(displayKey)).toBe(current);
    expect(mocks.success).not.toHaveBeenCalled();
    client.clear();
  },
);

it("does not dispatch a layout save using a previously read row belonging to another user", async () => {
  const { client, wrapper } = hookWrapper();
  const other = { ...beforeLayoutSave, userId: "user-b" };
  mocks.fetch.mockResolvedValueOnce(Response.json(acknowledge(other)));
  activateOperationLifetime(createOperationLifetime({ subject: "user-a" }));
  const read = renderHook(useDisplaySettings, { wrapper });
  await waitFor(() => expect(read.result.current.data).toEqual(other));
  const { result } = renderHook(useUpdateDisplaySettings, { wrapper });

  await act(async () => {
    await expect(result.current.mutateAsync({ dashboardWidgets: firstLayout })).rejects.toThrow(/for this account/);
  });
  expect(client.getQueryData(displayKey)).toEqual(other);
  expect(mocks.api).not.toHaveBeenCalled();
  expect(mocks.success).not.toHaveBeenCalled();
  client.clear();
});

it("keeps the original user bound through mutation preflight even when the cache is empty", async () => {
  const preflight = Promise.withResolvers<void>();
  const onMutate = vi.fn(() => preflight.promise);
  const { client, wrapper } = hookWrapper(new MutationCache({ onMutate }));
  activateOperationLifetime(createOperationLifetime({ subject: "user-a" }));
  const { result } = renderHook(useUpdateDisplaySettings, { wrapper });
  let save!: Promise<unknown>;
  act(() => { save = result.current.mutateAsync({ theme: "dark" }).catch(error => error); });
  await waitFor(() => expect(onMutate).toHaveBeenCalledOnce());
  await act(async () => {
    activateOperationLifetime(createOperationLifetime({ subject: "user-b" }));
    preflight.resolve();
    expect(await save).toBeInstanceOf(Error);
  });
  expect(mocks.api).not.toHaveBeenCalled();
  expect(mocks.success).not.toHaveBeenCalled();
  expect(client.getQueryData(displayKey)).toBeUndefined();
  client.clear();
});

it("loads a recap-only dashboard document through useDisplaySettings without dropping its sibling namespace", async () => {
  mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { settings: recapOnlySettings } })));
  const { client, wrapper } = hookWrapper();
  const { result } = renderHook(useDisplaySettings, { wrapper });
  await waitFor(() => expect(result.current.isFetching).toBe(false));
  expect(result.current.isError).toBe(false);
  expect(result.current.data).toEqual(recapOnlySettings);
  expect(mocks.api).not.toHaveBeenCalled();
  client.clear();
});

it("accepts a general display update acknowledgement containing only the recap namespace", async () => {
  const updated = { ...recapOnlySettings, theme: "dark" };
  mocks.api.mockResolvedValueOnce({ success: true, data: { settings: updated } });
  const { client, wrapper } = hookWrapper();
  const { result } = renderHook(useUpdateDisplaySettings, { wrapper });
  let returned: unknown;
  await act(async () => { returned = await result.current.mutateAsync({ theme: "dark" }); });
  expect(returned).toEqual(updated);
  expect(client.getQueryData(["displaySettings"])).toEqual(updated);
  expect(mocks.api).toHaveBeenCalledWith("/settings/display", { method: "PUT", body: JSON.stringify({ theme: "dark" }) });
  expect(mocks.api).toHaveBeenCalledTimes(1);
  expect(mocks.success).toHaveBeenCalledTimes(1);
  expect(mocks.success).toHaveBeenCalledWith("Display settings updated successfully");
  client.clear();
});

it.each([{ widgets: [] }, { version: 1 }, { widgets: "bad", version: 1 }, { widgets: [], version: "bad" }])("rejects a partial or malformed layout document: %j", async dashboardWidgets => {
  mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { settings: { ...settings, dashboardWidgets } } })));
  const { client, wrapper } = hookWrapper();
  const { result } = renderHook(useDisplaySettings, { wrapper });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.error?.message).toMatch(/invalid display settings/i);
  expect(mocks.api).not.toHaveBeenCalled();
  client.clear();
});
