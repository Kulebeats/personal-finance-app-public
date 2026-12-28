import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { useAccountsData } from "../hooks/useAccountsData";
import { personalEnvelope, personalPreferences, personalUserId } from "@/hooks/__tests__/personal-preferences-fixture";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import AccountsPage from "@/pages/Accounts";

const mocks = vi.hoisted(() => ({
  api: vi.fn(), fetch: vi.fn(), history: vi.fn(), allRefetch: vi.fn(),
  allError: null as Error | null,
  sessionLoading: false,
  allAccounts: [{
    id: "mine", type: "checking", name: "My account", balance: "100", currency: "ZMW",
    ownerUserId: "11111111-1111-4111-8111-111111111111" as string | null,
  }],
}));
vi.mock("@/lib/api", async original => ({ ...await original<typeof import("@/lib/api")>(), apiCall: mocks.api }));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: mocks.fetch }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ status: mocks.sessionLoading ? null : { state: "ready", subject: { id: "11111111-1111-4111-8111-111111111111" } }, loading: mocks.sessionLoading }) }));
vi.mock("@/hooks", async original => ({ ...await original<typeof import("@/hooks")>(),
  useNetWorthHistory: mocks.history, useExportAccountsSummary: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/OwnerFilter", () => ({
  OwnerFilter: ({ value, onChange }: { value: string | null; onChange: (value: string | null) => void }) => (
    <select aria-label="Filter accounts by owner" value={value ?? "shared"}
      onChange={event => onChange(event.target.value === "shared" ? null : event.target.value)}>
      <option value="all">All accounts</option>
      <option value={personalUserId}>My accounts</option>
      <option value="shared">Shared only</option>
    </select>
  ),
}));
vi.mock("../components/AddAccountModal", () => ({ AddAccountModal: () => null }));
vi.mock("recharts", () => ({ ResponsiveContainer: () => null, AreaChart: () => null,
  Area: () => null, XAxis: () => null, YAxis: () => null, Tooltip: () => null }));
const preferencesKey = ["userPreferences"] as const;
let client: QueryClient;
let wasOnline: boolean;
function wrapperFor(cached = true) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  if (cached) client.setQueryData(["userPreferences"], personalPreferences());
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
function mount(cached = true) {
  return renderHook(useAccountsData, { wrapper: wrapperFor(cached) });
}
beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  mocks.api.mockReset(); mocks.fetch.mockReset(); mocks.history.mockReset(); mocks.allRefetch.mockReset(); mocks.allError = null; mocks.sessionLoading = false;
  mocks.allAccounts = [{ id: "mine", type: "checking", name: "My account", balance: "100", currency: "ZMW", ownerUserId: personalUserId }];
  mocks.history.mockImplementation((_range: string, _scope: string, enabled = true) => ({
    data: enabled && !mocks.allError ? { accounts: mocks.allAccounts, series: [], latest: null, currentStatus: "unavailable" } : undefined,
    isLoading: false, error: enabled ? mocks.allError : null, refetch: mocks.allRefetch,
  }));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(wasOnline);
  vi.unstubAllGlobals();
});

it("restores Mine before enabling the coherent account frame", async () => {
  let resolve!: (value: Response) => void;
  mocks.fetch.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
  const { result } = mount(false);
  expect(result.current.ownerUserId).toBe("all");
  expect(mocks.history.mock.calls.every(([, , enabled]) => enabled === false)).toBe(true);
  await act(async () => { resolve(new Response(JSON.stringify(personalEnvelope({ defaultAccountFilter: "mine" })))); });
  await waitFor(() => expect(result.current.ownerUserId).toBe(personalUserId));
  expect(mocks.history.mock.calls.some(([range, scope, enabled, includeAccounts, owner]) =>
    range === "1m" && scope === "user" && enabled && includeAccounts && owner === personalUserId)).toBe(true);
  expect(result.current.accounts).toEqual(mocks.allAccounts);
  expect(mocks.api).not.toHaveBeenCalled();
});

it("defaults to All and includes the current user's first personal account without persisting fallback defaults", () => {
  const { result } = mount();
  expect(result.current.ownerUserId).toBe("all");
  expect(result.current.accounts).toEqual(mocks.allAccounts);
  expect(mocks.api).not.toHaveBeenCalled();
});

it("retains a failed Shared choice, retries its enum, resets to All, and keeps another member's choice temporary", async () => {
  const refusal = Object.assign(new Error("Internal filter details"), { status: 422, code: "VALIDATION_ERROR" });
  mocks.api.mockRejectedValueOnce(refusal).mockResolvedValueOnce(personalEnvelope({ defaultAccountFilter: "shared" })).mockResolvedValueOnce(personalEnvelope());
  const { result } = mount();
  act(() => { result.current.setOwnerUserId(null); });
  await waitFor(() => expect(result.current.filterSaveError).toBe("Some of the details aren't valid. Check them and try again."));
  expect(result.current.filterSaveError).not.toContain("Internal filter details");
  expect(result.current.ownerUserId).toBeNull();
  await act(async () => { await result.current.retryOwnerFilter(); });
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ defaultAccountFilter: "shared" });
  act(() => { result.current.resetOwnerFilter(); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3));
  expect(JSON.parse(mocks.api.mock.calls[2][1].body)).toEqual({ defaultAccountFilter: "all" });
  const foreign = "22222222-2222-4222-8222-222222222222";
  act(() => { result.current.setOwnerUserId(foreign); });
  expect(result.current.ownerUserId).toBe(foreign);
  expect(result.current.temporaryOwnerFilter).toBe(true);
  expect(mocks.api).toHaveBeenCalledTimes(3);
});

it("keeps a newer filter when the older queued save is acknowledged", async () => {
  let resolve!: (value: unknown) => void;
  mocks.api.mockReturnValueOnce(new Promise(yes => { resolve = yes; })).mockResolvedValueOnce(personalEnvelope({ defaultAccountFilter: "mine" }));
  const { result } = mount();
  act(() => { result.current.setOwnerUserId(null); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1));
  act(() => { result.current.setOwnerUserId(personalUserId); });
  expect(mocks.api).toHaveBeenCalledTimes(1);
  await act(async () => { resolve(personalEnvelope({ defaultAccountFilter: "shared" })); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
  expect(result.current.ownerUserId).toBe(personalUserId);
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ defaultAccountFilter: "mine" });
});

it("keeps an offline Shared choice local until an explicit retry after reconnect", async () => {
  mocks.api.mockResolvedValueOnce(personalEnvelope({ defaultAccountFilter: "shared" }));
  const { result } = mount();
  act(() => {
    onlineManager.setOnline(false);
    result.current.setOwnerUserId(null);
  });
  await waitFor(() => expect(result.current.filterSaveError).toMatch(/retry when you’re online/i));
  expect(result.current.ownerUserId).toBeNull();
  expect(result.current.filterSaving).toBe(false);
  expect(mocks.api).not.toHaveBeenCalled();
  expect(client.getQueryData(["userPreferences"])).toEqual(personalPreferences());

  await act(async () => { onlineManager.setOnline(true); });
  expect(result.current.ownerUserId).toBeNull();
  expect(mocks.api).not.toHaveBeenCalled();
  await act(async () => { await result.current.retryOwnerFilter(); });
  expect(mocks.api).toHaveBeenCalledOnce();
  expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({ defaultAccountFilter: "shared" });
  expect(result.current.filterSaveError).toBeNull();
  expect(client.getQueryData(["userPreferences"])).toEqual(personalPreferences({ defaultAccountFilter: "shared" }));
});

it("does not replay a newer filter queued before a brief disconnect", async () => {
  const sharedSave = Promise.withResolvers<unknown>();
  mocks.api.mockReturnValueOnce(sharedSave.promise)
    .mockResolvedValueOnce(personalEnvelope({ defaultAccountFilter: "mine" }));
  const { result } = mount();
  act(() => { result.current.setOwnerUserId(null); });
  await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  act(() => { result.current.setOwnerUserId(personalUserId); });
  expect(result.current.ownerUserId).toBe(personalUserId);
  expect(mocks.api).toHaveBeenCalledOnce();

  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    sharedSave.resolve(personalEnvelope({ defaultAccountFilter: "shared" }));
  });
  await waitFor(() => expect(result.current.filterSaveError).toBeTruthy());
  expect(result.current.ownerUserId).toBe(personalUserId);
  expect(mocks.api).toHaveBeenCalledOnce();
  expect(client.getQueryData(["userPreferences"])).toEqual(personalPreferences({ defaultAccountFilter: "shared" }));

  await act(async () => { await result.current.retryOwnerFilter(); });
  expect(mocks.api).toHaveBeenCalledTimes(2);
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ defaultAccountFilter: "mine" });
  expect(result.current.filterSaveError).toBeNull();
});

it("shows an offline saved-filter read as unavailable and retries the actual read on reconnect", async () => {
  onlineManager.setOnline(false);
  mocks.fetch.mockRejectedValueOnce(new Error("Saved filter read interrupted"))
    .mockResolvedValueOnce(Response.json(personalEnvelope({ defaultAccountFilter: "shared" })));
  const { result } = mount(false);
  await waitFor(() => expect(result.current.ownerPreferencesError).toBeInstanceOf(TypeError));
  expect(result.current.ownerPreferencesLoading).toBe(false);
  expect(result.current.ownerPreferencesReady).toBe(false);
  expect(mocks.history.mock.calls.every(([, , enabled]) => enabled === false)).toBe(true);
  await act(async () => { await result.current.retryOwnerPreferences(); });
  expect(mocks.fetch).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(result.current.ownerPreferencesError?.message).toBe("Saved filter read interrupted"));
  expect(result.current.ownerPreferencesReady).toBe(false);
  await act(async () => { await result.current.retryOwnerPreferences(); });
  await waitFor(() => expect(result.current.ownerPreferencesReady).toBe(true));
  expect(result.current.ownerUserId).toBeNull();
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(mocks.api).not.toHaveBeenCalled();
});

it("keeps an unknown saved filter unavailable on GET failure and retries without a write", async () => {
  mocks.fetch.mockRejectedValueOnce(new Error("Saved filter offline")).mockResolvedValueOnce(new Response(JSON.stringify(personalEnvelope())));
  const { result } = mount(false);
  await waitFor(() => expect(result.current.ownerPreferencesError?.message).toBe("Saved filter offline"));
  expect(mocks.history.mock.calls.every(([, , enabled]) => enabled === false)).toBe(true);
  await act(async () => { await result.current.retryOwnerPreferences(); });
  await waitFor(() => expect(result.current.accounts).toEqual(mocks.allAccounts));
  expect(mocks.api).not.toHaveBeenCalled();
});

it("keeps a restored Mine scope during a transient read loss, then withholds it on refusal", async () => {
  activateOperationLifetime(createOperationLifetime({ subject: personalUserId }));
  mocks.fetch.mockResolvedValueOnce(Response.json(personalEnvelope({ defaultAccountFilter: "mine" })))
    .mockRejectedValueOnce(new TypeError("Connection interrupted"))
    .mockResolvedValueOnce(Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }))
    .mockRejectedValueOnce(new TypeError("Still offline"));
  const { result } = mount(false);
  await waitFor(() => expect(result.current.accounts).toEqual(mocks.allAccounts));
  expect(result.current.ownerUserId).toBe(personalUserId);

  const exact = { queryKey: preferencesKey, exact: true } as const;
  await act(async () => { await client.resetQueries(exact); });
  await waitFor(() => expect(result.current.filterReadError).toBeTruthy());
  expect(client.getQueryData(preferencesKey)).toBeUndefined();
  expect(result.current.ownerPreferencesReady).toBe(true);
  expect(result.current.ownerPreferencesError).toBeNull();
  expect(result.current.ownerUserId).toBe(personalUserId);
  expect(result.current.accounts).toEqual(mocks.allAccounts);

  await act(async () => { await result.current.retryOwnerPreferences(); });
  await waitFor(() => expect(result.current.ownerPreferencesReady).toBe(false));
  expect(result.current.accounts).toBeUndefined();
  await act(async () => { await result.current.retryOwnerPreferences(); });
  expect(result.current.ownerPreferencesReady).toBe(false);
  expect(result.current.accounts).toBeUndefined();
  expect(mocks.api).not.toHaveBeenCalled();
});

it("keeps the selected account frame through a lost PUT, then reloads and saves only on explicit retries", async () => {
  const api = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  const transport = await vi.importActual<typeof import("@/lib/protected-fetch")>("@/lib/protected-fetch");
  api.clearCsrfToken();
  activateOperationLifetime(createOperationLifetime({ subject: personalUserId }));
  mocks.api.mockImplementation(api.apiCall);
  mocks.fetch.mockImplementation(transport.protectedFetch);
  mocks.allAccounts.push({
    id: "shared", type: "checking", name: "Shared cash", balance: "200", currency: "ZMW", ownerUserId: null,
  });
  const path = "/api/settings/user-preferences";
  const firstPut = Promise.withResolvers<Response>();
  const retryRead = Promise.withResolvers<Response>();
  const fetch: Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>> = vi.fn(async (input, init) => {
    const url = String(input);
    if (url === "/api/csrf-token") return Response.json({ csrfToken: "filter-token" });
    if (url !== path) throw new Error(`Unexpected request to ${url}`);
    if (init?.method === "PUT") {
      return puts().length === 1 ? firstPut.promise
        : Response.json(personalEnvelope({ defaultAccountFilter: "mine" }));
    }
    if (gets().length === 1) return Response.json(personalEnvelope({ defaultAccountFilter: "mine" }));
    if (gets().length === 2) return Response.json({ error: { message: "internal readback detail" } }, { status: 503 });
    return retryRead.promise;
  });
  const puts = () => fetch.mock.calls.filter(([url, init]) => url === path && init?.method === "PUT");
  const gets = () => fetch.mock.calls.filter(([url, init]) => url === path && !init?.method);
  vi.stubGlobal("fetch", fetch);
  const Wrapper = wrapperFor(false);
  render(<Wrapper><AccountsPage /></Wrapper>);
  expect(await screen.findByText("My account")).toBeVisible();
  const selector = screen.getByRole("combobox", { name: "Filter accounts by owner" });
  fireEvent.change(selector, { target: { value: "shared" } });
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(await screen.findByText("Shared cash")).toBeVisible();
  expect(screen.queryByText("My account")).not.toBeInTheDocument();

  await act(async () => {
    onlineManager.setOnline(false);
    firstPut.reject(new TypeError("Lost PUT reply"));
  });
  expect(await screen.findByText(/Could not confirm the saved account filter/)).toBeVisible();
  expect(screen.getByText("Shared cash")).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry Saving Filter" })).toBeDisabled();
  expect(gets()).toHaveLength(1);
  expect(screen.queryByText(/saved account filter could not be loaded/i)).not.toBeInTheDocument();

  await act(async () => { onlineManager.setOnline(true); });
  const retryLoad = await screen.findByRole("button", { name: "Retry Loading Filter" });
  expect(gets()).toHaveLength(2);
  expect(screen.getByText("Shared cash")).toBeVisible();
  expect(screen.queryByText("internal readback detail")).not.toBeInTheDocument();
  fireEvent.change(selector, { target: { value: personalUserId } });
  expect(await screen.findByText("My account")).toBeVisible();
  expect(screen.queryByText("Shared cash")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry Saving Filter" })).toBeDisabled();
  expect(puts()).toHaveLength(1);

  fireEvent.click(retryLoad);
  await waitFor(() => expect(gets()).toHaveLength(3));
  expect(screen.getByText("My account")).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry Saving Filter" })).toBeDisabled();
  expect(puts()).toHaveLength(1);
  await act(async () => { retryRead.resolve(Response.json(personalEnvelope({ defaultAccountFilter: "shared" }))); });
  const retrySave = screen.getByRole("button", { name: "Retry Saving Filter" });
  await waitFor(() => expect(retrySave).toBeEnabled());
  expect(selector).toHaveValue(personalUserId);
  fireEvent.click(retrySave);
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { defaultAccountFilter: "shared" }, { defaultAccountFilter: "mine" },
  ]);
  expect(gets()).toHaveLength(3);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry Saving Filter" })).not.toBeInTheDocument());
  expect(screen.getByText("My account")).toBeVisible();
  expect(screen.queryByText("Shared cash")).not.toBeInTheDocument();
  api.clearCsrfToken();
});

it("uses the authorized frame inventory to distinguish filtered-empty from no accessible accounts", async () => {
  const { result } = mount();
  mocks.api.mockResolvedValueOnce(personalEnvelope({ defaultAccountFilter: "shared" }));
  act(() => { result.current.setOwnerUserId(null); });
  await waitFor(() => expect(result.current.hasAccessibleAccounts).toBe(true));
  expect(result.current.isFiltered).toBe(true);
  expect(result.current.accounts).toEqual([]);
});

it("gates restored Mine while the current session identity is still loading", () => {
  mocks.sessionLoading = true;
  const { result, rerender } = mount();
  act(() => { client.setQueryData(["userPreferences"], personalPreferences({ defaultAccountFilter: "mine" })); });
  expect(mocks.history.mock.calls.every(([, , enabled]) => enabled === false)).toBe(true);
  expect(result.current.ownerPreferencesLoading).toBe(true);
  mocks.sessionLoading = false; rerender();
  expect(result.current.ownerUserId).toBe(personalUserId);
  expect(result.current.ownerPreferencesReady).toBe(true);
});

it("surfaces a frame inventory failure with a retry instead of claiming zero accessible accounts", async () => {
  const { result } = mount();
  mocks.allError = new Error("Accessible account count offline");
  act(() => { client.setQueryData(["userPreferences"], personalPreferences({ defaultAccountFilter: "shared" })); });
  await waitFor(() => expect(result.current.accountsError?.message).toBe("Accessible account count offline"));
  expect(result.current.hasAccessibleAccounts).toBeUndefined();
  act(() => { result.current.refetch(); });
  expect(mocks.allRefetch).toHaveBeenCalledTimes(1);
});

it("recognizes no accessible accounts only from the ready visible frame", async () => {
  mocks.allAccounts = [];
  const { result } = mount();
  act(() => { client.setQueryData(["userPreferences"], personalPreferences({ defaultAccountFilter: "shared" })); });
  await waitFor(() => expect(result.current.hasAccessibleAccounts).toBe(false));
  expect(result.current.accountsError).toBeNull();
});
