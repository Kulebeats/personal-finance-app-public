import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { NotificationsForm } from "../NotificationsForm";
import { notificationPreferencesKey, useUpdateNotificationPreferences, type NotificationPreference } from "@/hooks/use-settings";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient, retireDataClient } from "@/lib/queryClient";

const { mockFetch, mockApiCall, successToast, errorToast } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockApiCall: vi.fn(),
  successToast: vi.fn(),
  errorToast: vi.fn(),
}));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: mockFetch }));
vi.mock("@/lib/api", () => ({ apiCall: mockApiCall, securityApi: {} }));
vi.mock("sonner", () => ({ toast: { success: successToast, error: errorToast } }));

const row = (notificationType: string, changes: Partial<NotificationPreference> = {}): NotificationPreference => ({
  id: notificationType,
  userId: "owner-a",
  notificationType,
  inAppEnabled: true,
  emailEnabled: false,
  pushEnabled: false,
  thresholdAmount: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...changes,
});

let client: QueryClient;
function mountForm(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  client = queryClient;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const view = render(<NotificationsForm />, { wrapper });
  return { ...view, ready: () => screen.findByRole("button", { name: "Save notification preferences" }) };
}
function mount(rows: NotificationPreference[], queryClient?: QueryClient) {
  mockFetch.mockResolvedValue({ ok: true, json: async () => ({ data: { preferences: rows } }) });
  return mountForm(queryClient);
}
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save notification preferences" }));
const email = () => screen.getByRole("switch", { name: "Enable Large Transactions email notifications" });
const push = () => screen.getByRole("switch", { name: "Enable Large Transactions push notifications" });
const amount = () => screen.getByRole("spinbutton", { name: "Amount threshold for Large Transactions" });

beforeEach(() => {
  mockFetch.mockReset(); mockApiCall.mockReset(); successToast.mockReset(); errorToast.mockReset();
});
afterEach(() => { client?.clear(); retireOperationLifetime(); });

describe("notification preference reads", () => {
  const waiting = "Waiting for a connection to load notification preferences.";
  const read = (preferences: unknown) => Response.json({ data: { preferences } });
  let wasOnline: boolean;

  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
  });
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(wasOnline);
  });

  function expectNoEditor() {
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save notification preferences" })).not.toBeInTheDocument();
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(mockApiCall).not.toHaveBeenCalled();
  }

  it("waits on a cold offline mount and opens the editor only after the resumed GET succeeds", async () => {
    const response = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(response.promise);
    onlineManager.setOnline(false);
    const { ready } = mountForm();

    expect(await screen.findByText(waiting)).toHaveAttribute("role", "status");
    expect(client.getQueryState(["notificationPreferences"])?.fetchStatus).toBe("paused");
    expect(mockFetch).not.toHaveBeenCalled();
    expectNoEditor();

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledExactlyOnceWith("/api/settings/notifications", { credentials: "include" }));
    expectNoEditor();
    expect(await screen.findByText("Loading notification preferences")).toBeInTheDocument();
    await act(async () => { response.resolve(read([row("large_transaction", { emailEnabled: true, thresholdAmount: "87.50" })])); });

    expect(await ready()).toBeEnabled();
    expect(email()).toHaveAttribute("data-state", "checked");
    expect(amount()).toHaveValue(87.5);
    save();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockApiCall).not.toHaveBeenCalled();
    expect(client.getMutationCache().getAll()).toEqual([]);
  });

  it.each([
    { name: "an HTTP failure", first: () => new Response(null, { status: 503 }) },
    { name: "a null list", first: () => read(null) },
    { name: "a non-array list", first: () => read({}) },
    { name: "an invalid row", first: () => read([null]) },
    { name: "a malformed channel", first: () => read([{ ...row("large_transaction"), emailEnabled: "false" }]) },
  ])("offers a GET retry after $name and accepts an empty list only after recovery", async ({ first }) => {
    const recovery = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(first()).mockReturnValueOnce(recovery.promise);
    const { ready } = mountForm();

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load notification preferences");
    expectNoEditor();
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Loading notification preferences");
    const retrying = screen.queryByRole("button", { name: "Try Again" });
    if (retrying) expect(retrying).toBeDisabled();
    expect(mockFetch.mock.calls).toEqual([
      ["/api/settings/notifications", { credentials: "include" }],
      ["/api/settings/notifications", { credentials: "include" }],
    ]);
    expectNoEditor();

    await act(async () => { recovery.resolve(read([])); });
    expect(await ready()).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(email()).toHaveAttribute("data-state", "unchecked");
    save();
    expect(mockApiCall).not.toHaveBeenCalled();
  });

  it("keeps a draft and its controls available during a normal focus refetch", async () => {
    const refresh = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(read([{ ...row("large_transaction"), emailEnabled: null }])).mockReturnValueOnce(refresh.promise);
    const { ready } = mountForm();
    const saveButton = await ready();
    fireEvent.click(email());

    act(() => { client.getQueryCache().onFocus(); });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(saveButton).toBeEnabled();
    expect(email()).toHaveAttribute("data-state", "checked");

    await act(async () => { refresh.resolve(read([row("large_transaction", { thresholdAmount: "42" })])); });
    await waitFor(() => expect(amount()).toHaveValue(42));
    expect(email()).toHaveAttribute("data-state", "checked");
    expect(mockApiCall).not.toHaveBeenCalled();
  });

  it("keeps a cached draft but admits no save from disconnect through the resumed read", async () => {
    const key = ["notificationPreferences"];
    const initial = row("large_transaction", { thresholdAmount: "28.50" });
    const refresh = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(read([initial])).mockReturnValueOnce(refresh.promise);
    const operation = createOperationLifetime({ subject: "owner-a", household: "household-a" });
    activateOperationLifetime(operation);
    const { ready } = mountForm(createDataQueryClient(undefined, operation));
    const saveButton = await ready();
    fireEvent.click(email());
    expect(saveButton).toBeEnabled();
    expect(amount()).toHaveValue(28.5);

    await act(async () => {
      onlineManager.setOnline(false);
      saveButton.click();
    });
    expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
    expect(saveButton).toBeDisabled();
    expect(saveButton).toHaveAccessibleDescription(/offline/i);
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(mockApiCall).not.toHaveBeenCalled();

    await act(async () => {
      void client.invalidateQueries({ queryKey: key });
      expect(client.getQueryState(key)).toMatchObject({ status: "success", fetchStatus: "paused", data: [initial] });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      onlineManager.setOnline(true);
      await client.resumePausedMutations();
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(client.getQueryState(key)).toMatchObject({ status: "success", fetchStatus: "fetching", data: [initial] });
    expect(saveButton).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for notification preferences to refresh before saving.");
    expect(saveButton).toHaveAccessibleDescription(/refresh before saving/i);
    expect(email()).toHaveAttribute("data-state", "checked");
    fireEvent.click(saveButton);
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(mockApiCall).not.toHaveBeenCalled();

    await act(async () => { refresh.resolve(read([row("large_transaction", { thresholdAmount: "42" })])); });
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(amount()).toHaveValue(42);
    expect(email()).toHaveAttribute("data-state", "checked");
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(mockApiCall).not.toHaveBeenCalled();

    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { emailEnabled: true, thresholdAmount: "42" })] } });
    fireEvent.click(saveButton);
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledExactlyOnceWith(
      "/settings/notifications",
      { method: "PUT", body: JSON.stringify({ preferences: [{ notificationType: "large_transaction", emailEnabled: true }] }) },
      true, false, operation,
    ));
    await waitFor(() => expect(successToast).toHaveBeenCalledTimes(1));
  });

  it.each([
    { phase: "paused", resume: false, remount: false },
    { phase: "resumed", resume: true, remount: false },
    { phase: "resumed after a same-client remount", resume: true, remount: true },
  ])("requires a full read when a save completes during a refresh that is $phase", async ({ resume, remount }) => {
    const queryKey = ["notificationPreferences"];
    const initial = [row("large_transaction"), row("budget_warning")];
    const saved = row("large_transaction", { emailEnabled: true });
    const current = [saved, row("budget_warning", { emailEnabled: true })];
    const put = Promise.withResolvers<{ data: { preferences: NotificationPreference[] } }>();
    const stale = Promise.withResolvers<Response>();
    const replacement = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(read(initial));
    if (resume) mockFetch.mockReturnValueOnce(stale.promise);
    mockFetch.mockReturnValueOnce(replacement.promise);
    mockApiCall.mockReturnValueOnce(put.promise);
    const operation = createOperationLifetime({ subject: "owner-a" });
    activateOperationLifetime(operation);
    const queryClient = createDataQueryClient(undefined, operation);
    const firstForm = mountForm(queryClient);
    let saveButton = await firstForm.ready();
    fireEvent.click(email());
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    if (remount) firstForm.unmount();
    else fireEvent.click(push());

    act(() => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey, exact: true });
    });
    if (remount) {
      saveButton = await mountForm(queryClient).ready();
      fireEvent.click(push());
    }
    expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused");
    if (resume) {
      await act(async () => { onlineManager.setOnline(true); });
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching");
    }

    await act(async () => { put.resolve({ data: { preferences: [saved] } }); });
    await waitFor(() => expect(successToast).toHaveBeenCalledTimes(1));
    expect(client.getQueryData(queryKey)).toEqual([saved, initial[1]]);
    expect(saveButton).toBeDisabled();
    if (!resume) {
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused");
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await act(async () => { onlineManager.setOnline(true); });
    }

    const readsBeforeRetry = resume ? 3 : 2;
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(readsBeforeRetry));
    expect(saveButton).toBeDisabled();
    expect(saveButton).toHaveAccessibleDescription(/refresh before saving/i);
    fireEvent.click(saveButton);
    expect(mockApiCall).toHaveBeenCalledTimes(1);
    if (resume) {
      const staleReply = read(initial);
      const decodeStale = vi.spyOn(staleReply, "json");
      await act(async () => { stale.resolve(staleReply); });
      await waitFor(() => expect(decodeStale).toHaveBeenCalledTimes(1));
      await act(async () => { await decodeStale.mock.results[0].value; });
      expect(client.getQueryData(queryKey)).toEqual([saved, initial[1]]);
      expect(saveButton).toBeDisabled();
      await act(async () => { replacement.resolve(read(current)); });
    } else {
      await act(async () => { replacement.resolve(new Response(null, { status: 503 })); });
      expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load notification preferences");
      expect(saveButton).not.toBeInTheDocument();
      mockFetch.mockReturnValueOnce(retry.promise);
      fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(readsBeforeRetry + 1));
      expect(screen.queryByRole("button", { name: "Save notification preferences" })).not.toBeInTheDocument();
      expect(mockApiCall).toHaveBeenCalledTimes(1);
      await act(async () => { retry.resolve(read(current)); });
    }

    await waitFor(() => expect(screen.getByRole("button", { name: "Save notification preferences" })).toBeEnabled());
    expect(client.getQueryData(queryKey)).toEqual(current);
    expect(screen.getByRole("switch", { name: "Enable Budget Warning email notifications" })).toHaveAttribute("data-state", "checked");
    expect(email()).toHaveAttribute("data-state", "checked");
    expect(push()).toHaveAttribute("data-state", "checked");
    expect(mockApiCall).toHaveBeenCalledTimes(1);
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [{ ...saved, pushEnabled: true }] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledTimes(2));
    expect(mockApiCall).toHaveBeenLastCalledWith(
      "/settings/notifications",
      { method: "PUT", body: JSON.stringify({ preferences: [{ notificationType: "large_transaction", pushEnabled: true }] }) },
      true, false, operation,
    );

    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe("notification preference partial saves", () => {
  it("submits only changed fields on visible rows and preserves untouched legacy rows in cache", async () => {
    const legacy = row("legacy_unknown", { emailEnabled: true });
    mount([row("large_transaction"), row("budget_warning"), legacy]);
    await screen.findByRole("button", { name: "Save notification preferences" });
    save();
    expect(mockApiCall).not.toHaveBeenCalled();
    fireEvent.click(email());
    fireEvent.click(email());
    save();
    expect(mockApiCall).not.toHaveBeenCalled();

    fireEvent.click(email());
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { emailEnabled: true })] } });
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({ preferences: [{ notificationType: "large_transaction", emailEnabled: true }] });
    await waitFor(() => expect(client.getQueryData<NotificationPreference[]>(["notificationPreferences"])?.find(pref => pref.notificationType === "large_transaction")?.emailEnabled).toBe(true));
    expect(client.getQueryData<NotificationPreference[]>(["notificationPreferences"])).toContainEqual(legacy);
    expect(client.getQueryData<NotificationPreference[]>(["notificationPreferences"])?.some(pref => pref.notificationType === "budget_warning")).toBe(true);
    save();
    expect(mockApiCall).toHaveBeenCalledTimes(1);
  });

  async function refreshFromElsewhere(preference: NotificationPreference) {
    mockFetch.mockResolvedValueOnce(Response.json({ data: { preferences: [preference] } }));
    await act(async () => {
      await client.refetchQueries({ queryKey: notificationPreferencesKey, exact: true });
    });
    expect(client.getQueryData(notificationPreferencesKey)).toEqual([preference]);
  }

  it("shows a refreshed toggle after it is changed back and saves only an unrelated toggle", async () => {
    const initial = row("large_transaction");
    const refreshed = { ...initial, emailEnabled: true };
    const { ready } = mount([initial]);
    await ready();
    expect(email()).toHaveAttribute("data-state", "unchecked");
    fireEvent.click(email());
    expect(email()).toHaveAttribute("data-state", "checked");
    fireEvent.click(email());
    expect(email()).toHaveAttribute("data-state", "unchecked");

    await refreshFromElsewhere(refreshed);
    await waitFor(() => expect(email()).toHaveAttribute("data-state", "checked"));
    expect(mockApiCall).not.toHaveBeenCalled();
    fireEvent.click(push());
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [{ ...refreshed, pushEnabled: true }] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledOnce());
    expect(mockApiCall).toHaveBeenCalledOnce();
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", pushEnabled: true }],
    });
    expect(email()).toHaveAttribute("data-state", "checked");
  });

  it.each([
    { name: "blank", initial: null, reverted: "", initialControl: null, refreshed: "36.50", refreshedControl: 36.5 },
    { name: "zero", initial: "0.00", reverted: "0", initialControl: 0, refreshed: null, refreshedControl: null },
  ])("shows the refreshed threshold after it is changed back to $name and saves only the edited channel", async ({
    initial, reverted, initialControl, refreshed, refreshedControl,
  }) => {
    const starting = row("large_transaction", { thresholdAmount: initial });
    const fromElsewhere = { ...starting, thresholdAmount: refreshed };
    const { ready } = mount([starting]);
    await ready();
    expect(amount()).toHaveValue(initialControl);
    fireEvent.change(amount(), { target: { value: "18.25" } });
    expect(amount()).toHaveValue(18.25);
    fireEvent.change(amount(), { target: { value: reverted } });
    expect(amount()).toHaveValue(initialControl);

    await refreshFromElsewhere(fromElsewhere);
    await waitFor(() => expect(amount()).toHaveValue(refreshedControl));
    expect(mockApiCall).not.toHaveBeenCalled();
    fireEvent.click(email());
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [{ ...fromElsewhere, emailEnabled: true }] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledOnce());
    expect(mockApiCall).toHaveBeenCalledOnce();
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", emailEnabled: true }],
    });
    expect(amount()).toHaveValue(refreshedControl);
  });

  it("drops a reverted toggle that was not part of the in-flight save", async () => {
    const initial = row("large_transaction");
    const saved = { ...initial, emailEnabled: true };
    const saving = Promise.withResolvers<{ data: { preferences: NotificationPreference[] } }>();
    mockApiCall.mockReturnValueOnce(saving.promise);
    const { ready } = mount([initial]);
    const saveButton = await ready();
    fireEvent.click(email());
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledOnce());
    expect(saveButton).toBeDisabled();
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", emailEnabled: true }],
    });
    fireEvent.click(push());
    expect(push()).toHaveAttribute("data-state", "checked");
    fireEvent.click(push());
    expect(push()).toHaveAttribute("data-state", "unchecked");
    await act(async () => { saving.resolve({ data: { preferences: [saved] } }); });
    await waitFor(() => expect(saveButton).toBeEnabled());

    const refreshed = { ...saved, pushEnabled: true };
    await refreshFromElsewhere(refreshed);
    await waitFor(() => expect(push()).toHaveAttribute("data-state", "checked"));
    fireEvent.change(amount(), { target: { value: "12.50" } });
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [{ ...refreshed, thresholdAmount: "12.50" }] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledTimes(2));
    expect(mockApiCall).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", thresholdAmount: "12.50" }],
    });
    expect(push()).toHaveAttribute("data-state", "checked");
  });

  it("sends explicit null to clear a threshold and preserves zero", async () => {
    mount([row("large_transaction", { thresholdAmount: "10" })]);
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.change(amount(), { target: { value: "" } });
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { thresholdAmount: null })] } });
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({ preferences: [{ notificationType: "large_transaction", thresholdAmount: null }] });
    await waitFor(() => expect(amount()).toHaveValue(null));
    fireEvent.change(amount(), { target: { value: "0" } });
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { thresholdAmount: "0" })] } });
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2));
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({ preferences: [{ notificationType: "large_transaction", thresholdAmount: "0" }] });
  });

  it("keeps the raw zero editable while entering a fractional threshold", async () => {
    const initial = row("large_transaction", { thresholdAmount: "0.00" });
    const { ready } = mount([initial]);
    await ready();
    const input = amount();
    if (!(input instanceof HTMLInputElement)) throw new Error("Expected a native number input for the threshold");
    expect(input.value).toBe("0.00");
    fireEvent.change(input, { target: { value: "0" } });
    expect(input.value).toBe("0");
    fireEvent.change(input, { target: { value: "0.25" } });
    expect(input.value).toBe("0.25");
    expect(mockApiCall).not.toHaveBeenCalled();

    mockApiCall.mockResolvedValueOnce({ data: { preferences: [{ ...initial, thresholdAmount: "0.25" }] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledOnce());
    expect(mockApiCall).toHaveBeenCalledOnce();
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", thresholdAmount: "0.25" }],
    });
  });

  it("creates a missing row with only the edited field", async () => {
    mount([]);
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.click(email());
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { emailEnabled: true })] } });
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({ preferences: [{ notificationType: "large_transaction", emailEnabled: true }] });
  });

  it("retains newer edits when an older save completes and when cache refreshes", async () => {
    let resolve!: (value: unknown) => void;
    mockApiCall.mockImplementationOnce(() => new Promise(value => { resolve = value; }));
    mount([row("large_transaction")]);
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.click(email());
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    fireEvent.click(email()); // newer intent returns to the old fetched value
    fireEvent.click(push());
    act(() => client.setQueryData(["notificationPreferences"], [row("large_transaction")]));
    expect(email()).toHaveAttribute("data-state", "unchecked");
    expect(push()).toHaveAttribute("data-state", "checked");
    await act(async () => resolve({ data: { preferences: [row("large_transaction", { emailEnabled: true })] } }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save notification preferences" })).toBeEnabled());
    expect(email()).toHaveAttribute("data-state", "unchecked");
    expect(push()).toHaveAttribute("data-state", "checked");
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { emailEnabled: false, pushEnabled: true })] } });
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2));
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({ preferences: [{ notificationType: "large_transaction", emailEnabled: false, pushEnabled: true }] });
  });

  it.each(["before", "after"] as const)("preserves a checkbox reversed %s the lost save reply settles", async order => {
    const initial = row("large_transaction");
    const committed = { ...initial, emailEnabled: true };
    const pending = Promise.withResolvers<{ data: { preferences: NotificationPreference[] } }>();
    mockApiCall.mockReturnValueOnce(pending.promise);
    const { ready } = mount([initial], createDataQueryClient());
    const saveButton = await ready();
    fireEvent.click(email());
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledOnce());
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", emailEnabled: true }],
    });
    expect(saveButton).toBeDisabled();
    const reverse = () => {
      expect(email()).toHaveAttribute("data-state", "checked");
      fireEvent.click(email());
      expect(email()).toHaveAttribute("data-state", "unchecked");
    };
    if (order === "before") reverse();

    await act(async () => { pending.reject(new TypeError("Response lost after dispatch")); });
    await waitFor(() => expect(errorToast).toHaveBeenCalledOnce());
    expect(successToast).not.toHaveBeenCalled();
    expect(mockApiCall).toHaveBeenCalledOnce();
    if (order === "after") {
      await waitFor(() => expect(saveButton).toBeEnabled());
      expect(mockFetch).toHaveBeenCalledOnce();
      reverse();
    }
    await refreshFromElsewhere(committed);
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(email()).toHaveAttribute("data-state", "unchecked");

    mockApiCall.mockResolvedValueOnce({ data: { preferences: [initial] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledOnce());
    expect(mockApiCall).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", emailEnabled: false }],
    });
    expect(email()).toHaveAttribute("data-state", "unchecked");

    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(client.getQueryData(notificationPreferencesKey)).toEqual([initial]);
    fireEvent.click(email());
    reverse();
    await refreshFromElsewhere(committed);
    await waitFor(() => expect(email()).toHaveAttribute("data-state", "checked"));
    expect(mockApiCall).toHaveBeenCalledTimes(2);
  });

  it("retires the reversal when a read started after the lost reply confirms the intended value", async () => {
    const initial = row("large_transaction");
    const pending = Promise.withResolvers<never>();
    mockApiCall.mockReturnValueOnce(pending.promise);
    const { ready } = mount([initial], createDataQueryClient());
    const saveButton = await ready();
    fireEvent.click(email());
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledOnce());
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", emailEnabled: true }],
    });

    await act(async () => { pending.reject(new TypeError("Response lost after dispatch")); });
    await waitFor(() => expect(errorToast).toHaveBeenCalledOnce());
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(email()).toHaveAttribute("data-state", "checked");
    fireEvent.click(email());
    expect(email()).toHaveAttribute("data-state", "unchecked");

    await refreshFromElsewhere(initial);
    expect(email()).toHaveAttribute("data-state", "unchecked");
    await act(async () => { save(); });
    expect(mockApiCall).toHaveBeenCalledOnce();
    expect(successToast).not.toHaveBeenCalled();

    const refreshed = { ...initial, emailEnabled: true };
    await refreshFromElsewhere(refreshed);
    await waitFor(() => expect(email()).toHaveAttribute("data-state", "checked"));
    fireEvent.click(push());
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [{ ...refreshed, pushEnabled: true }] } });
    save();
    await waitFor(() => expect(successToast).toHaveBeenCalledOnce());
    expect(mockApiCall).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", pushEnabled: true }],
    });
    expect(email()).toHaveAttribute("data-state", "checked");
  });

  it("preserves the reversal when a matching read started before the lost reply", async () => {
    const initial = row("large_transaction");
    const pending = Promise.withResolvers<never>();
    mockApiCall.mockReturnValueOnce(pending.promise);
    const { ready } = mount([initial], createDataQueryClient());
    await ready();
    fireEvent.click(email());
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledOnce());
    expect(JSON.parse(mockApiCall.mock.calls[0][1].body)).toEqual({
      preferences: [{ notificationType: "large_transaction", emailEnabled: true }],
    });

    const earlyRead = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(earlyRead.promise);
    let refreshing: Promise<void> | undefined;
    act(() => { refreshing = client.refetchQueries({ queryKey: notificationPreferencesKey, exact: true }); });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(client.getQueryState(notificationPreferencesKey)?.fetchStatus).toBe("fetching");
    await act(async () => { pending.reject(new TypeError("Response lost after dispatch")); });
    await waitFor(() => expect(errorToast).toHaveBeenCalledOnce());
    expect(email()).toHaveAttribute("data-state", "checked");
    fireEvent.click(email());
    expect(email()).toHaveAttribute("data-state", "unchecked");

    await act(async () => {
      earlyRead.resolve(Response.json({ data: { preferences: [initial] } }));
      await refreshing;
    });
    expect(email()).toHaveAttribute("data-state", "unchecked");
    expect(mockApiCall).toHaveBeenCalledOnce();
    await refreshFromElsewhere({ ...initial, emailEnabled: true, thresholdAmount: "42.50" });
    await waitFor(() => expect(amount()).toHaveValue(42.5));
    expect(email()).toHaveAttribute("data-state", "unchecked");
    expect(mockApiCall).toHaveBeenCalledOnce();
  });

  it("retains drafts after a failed save for a changed-field retry", async () => {
    mount([row("large_transaction")], createDataQueryClient());
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.click(email());
    mockApiCall.mockRejectedValueOnce(new Error("offline"));
    save();
    await waitFor(() => expect(errorToast).toHaveBeenCalledTimes(1));
    fireEvent.click(push());
    mockApiCall.mockResolvedValueOnce({ data: { preferences: [row("large_transaction", { emailEnabled: true, pushEnabled: true })] } });
    save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2));
    expect(JSON.parse(mockApiCall.mock.calls[1][1].body)).toEqual({ preferences: [{ notificationType: "large_transaction", emailEnabled: true, pushEnabled: true }] });
  });

  it("ignores a late old-identity mutation completion", async () => {
    const oldOperation = createOperationLifetime({ subject: "owner-a" });
    activateOperationLifetime(oldOperation);
    let resolve!: (value: unknown) => void;
    mockApiCall.mockImplementationOnce(() => new Promise(value => { resolve = value; }));
    mount([row("large_transaction")]);
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.click(email()); save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    activateOperationLifetime(createOperationLifetime({ subject: "owner-b" }));
    await act(async () => resolve({ data: { preferences: [row("large_transaction", { emailEnabled: true })] } }));
    expect(client.getQueryData<NotificationPreference[]>(["notificationPreferences"])?.[0]?.emailEnabled).toBe(false);
    expect(successToast).not.toHaveBeenCalled();
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("does not show a late old-identity mutation error", async () => {
    const oldOperation = createOperationLifetime({ subject: "owner-a" });
    activateOperationLifetime(oldOperation);
    let reject!: (reason: Error) => void;
    mockApiCall.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    mount([row("large_transaction")], createDataQueryClient(undefined, oldOperation));
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.click(email()); save();
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1));
    retireDataClient(client);
    activateOperationLifetime(createOperationLifetime({ subject: "owner-b" }));
    await act(async () => reject(new Error("old session failed")));
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("the protected query client blocks a mutation before dispatch when its lifetime retires", async () => {
    const oldOperation = createOperationLifetime({ subject: "owner-a" });
    activateOperationLifetime(oldOperation);
    client = createDataQueryClient(undefined, oldOperation);
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useUpdateNotificationPreferences(), { wrapper });
    let pending!: Promise<NotificationPreference[]>;
    act(() => {
      pending = result.current.mutateAsync({ preferences: [{ notificationType: "large_transaction", emailEnabled: true }] });
      activateOperationLifetime(createOperationLifetime({ subject: "owner-b" }));
    });
    await act(async () => expect(pending).rejects.toThrow(/session changed/i));
    expect(mockApiCall).not.toHaveBeenCalled();
    expect(successToast).not.toHaveBeenCalled();
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("a keyed data provider remount starts the next identity with a fresh draft", async () => {
    const oldOperation = createOperationLifetime({ subject: "owner-a" });
    activateOperationLifetime(oldOperation);
    const oldClient = createDataQueryClient(undefined, oldOperation);
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ data: { preferences: [row("large_transaction")] } }) });
    const view = render(<QueryClientProvider key="owner-a" client={oldClient}><NotificationsForm /></QueryClientProvider>);
    await screen.findByRole("button", { name: "Save notification preferences" });
    fireEvent.click(email());
    expect(email()).toHaveAttribute("data-state", "checked");

    retireDataClient(oldClient);
    const nextOperation = createOperationLifetime({ subject: "owner-b" });
    activateOperationLifetime(nextOperation);
    client = createDataQueryClient(undefined, nextOperation);
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ data: { preferences: [row("large_transaction", { userId: "owner-b" })] } }) });
    view.rerender(<QueryClientProvider key="owner-b" client={client}><NotificationsForm /></QueryClientProvider>);
    await waitFor(() => expect(client.getQueryData<NotificationPreference[]>(["notificationPreferences"])?.[0]?.userId).toBe("owner-b"));
    expect(email()).toHaveAttribute("data-state", "unchecked");
    save();
    expect(mockApiCall).not.toHaveBeenCalled();
  });
});
