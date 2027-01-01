import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { DisplayForm } from "../DisplayForm";
import { displaySettingsKey } from "../display-editor-data";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

let afterDisplayHydration: ((locale: string | null) => void) | undefined;

vi.mock("../useDisplayEditor", async importOriginal => {
  const actual = await importOriginal<typeof import("../useDisplayEditor")>();
  return {
    useDisplayEditor() {
      const editor = actual.useDisplayEditor();
      // The editor applies fresh settings in its preceding effect. Deliver the pending
      // selection before the resulting controller render can register fields again.
      useEffect(() => { afterDisplayHydration?.(editor.form.getValues("locale")); });
      return editor;
    },
  };
});

const savedSettings = {
  userId: "owner", theme: "light", locale: "en-ZM", timezone: "Africa/Lusaka", numberFormat: "IN",
  dateFormat: "DD-MM-YYYY", firstDayOfWeek: "Wednesday", viewMode: "comfortable", currency: "ZMW",
  currencyPosition: "after", dashboardWidgets: { version: 1, widgets: [], weeklyRecap: { dayOfWeek: 3 } },
  reportWidgetPreferences: { visible: true },
};
const legacySettings = {
  ...savedSettings, theme: null, locale: " ", timezone: "  ", numberFormat: null, dateFormat: "", firstDayOfWeek: null,
};
const lusaka = "UTC+02:00 Lusaka, Zambia";
const settingsResponse = (settings: unknown) => Response.json({ success: true, data: { settings } });
const csrfResponse = () => Response.json({ csrfToken: "display-test-csrf" });
const retryName = "Retry loading display settings";
const saveButton = () => screen.getByRole("button", { name: "Save display settings" });
const theme = () => screen.getByRole("combobox", { name: "Select theme preference" });
const signIn = (subject = savedSettings.userId) => activateOperationLifetime(createOperationLifetime({ subject }));

let client: QueryClient;
let previousOnline: boolean;

function mount(responses: Array<Response | Promise<Response>>) {
  const get = vi.fn(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected display GET");
    return response;
  });
  const put = vi.fn((): Response | Promise<Response> => { throw new Error("Unexpected display PUT"); });
  const token = vi.fn((): Response | Promise<Response> => csrfResponse());
  const writes: Array<{ patch: unknown; subject: string | null; csrf: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/csrf-token") return token();
    if (url === "/api/settings/display") {
      if ((init?.method ?? "GET") === "GET") return get();
      if (init?.method === "PUT") {
        const headers = new Headers(init.headers);
        writes.push({ patch: JSON.parse(String(init.body)), subject: headers.get("x-capital-subject"), csrf: headers.get("x-csrf-token") });
        return put();
      }
    }
    throw new Error(`Unexpected display request: ${url}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const view = () => <QueryClientProvider client={client}><DisplayForm /></QueryClientProvider>;
  return { ...render(view()), view, get, put, token, writes };
}

function expectNoEditor() {
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save display settings" })).not.toBeInTheDocument();
}

async function choose(label: string, option: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("combobox", { name: label }));
  await user.click(await screen.findByRole("option", { name: option }));
}

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.clearAllMocks();
  signIn();
});

afterEach(() => {
  afterDisplayHydration = undefined;
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(previousOnline);
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it.each([
  { name: "a failed GET", first: () => new Response(null, { status: 503 }) },
  { name: "an unsuccessful GET envelope", first: () => Response.json({ success: false, data: { settings: savedSettings } }) },
  { name: "missing settings", first: () => Response.json({ success: true, data: {} }) },
  { name: "an incomplete editor baseline", first: () => settingsResponse({ userId: "owner", locale: "en-US" }) },
  { name: "an editor field of the wrong type", first: () => settingsResponse({ ...savedSettings, timezone: 42 }) },
  { name: "a missing editor field", first: () => settingsResponse({ ...savedSettings, dateFormat: undefined }) },
  { name: "an invalid saved enum", first: () => settingsResponse({ ...savedSettings, firstDayOfWeek: "Tomorrow" }) },
  { name: "another subject", first: () => settingsResponse({ ...savedSettings, userId: "other" }) },
])("waits for a usable GET after $name before opening the editor", async ({ first }) => {
  const recovery = Promise.withResolvers<Response>();
  const { get, writes, token } = mount([first(), recovery.promise]);
  expect(await screen.findByRole("alert")).toHaveTextContent("Display settings could not be verified.");
  expectNoEditor();

  fireEvent.click(screen.getByRole("button", { name: retryName }));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expectNoEditor();
  await act(async () => { recovery.resolve(settingsResponse(savedSettings)); });
  expect(await screen.findByRole("combobox", { name: "Select number format" })).toHaveTextContent("IN (saved, shown in US format)");
  expect(screen.getByRole("combobox", { name: "Select first day of week" })).toHaveTextContent("Wednesday");
  expect(screen.getByRole("combobox", { name: "Select language and locale" })).toHaveTextContent("en-ZM");
  expect(screen.getByRole("combobox", { name: "Select date format" })).toHaveTextContent("DD-MM-YYYY");
  expect(saveButton()).toBeDisabled();
  expect(screen.getByText("No unsaved changes.")).toBeInTheDocument();
  fireEvent.click(saveButton());
  expect(writes).toEqual([]);
  expect(token).not.toHaveBeenCalled();
});

it("shows the documented defaults as hints for an entirely unset row", async () => {
  const { writes } = mount([settingsResponse({ ...legacySettings, locale: null, timezone: null, dateFormat: null, viewMode: null })]);
  expect(await screen.findByRole("combobox", { name: "Select theme preference" })).toHaveTextContent("Not set (default System)");
  expect(screen.getByRole("combobox", { name: "Select language and locale" })).toHaveTextContent("Not set (default en-US)");
  expect(screen.getByRole("combobox", { name: "Select display timezone" })).toHaveTextContent("Not set (default Africa/Lusaka)");
  expect(screen.getByRole("combobox", { name: "Select number format" })).toHaveTextContent("Not set (default US)");
  expect(screen.getByRole("combobox", { name: "Select date format" })).toHaveTextContent("Not set (default MM/DD/YYYY)");
  expect(screen.getByRole("combobox", { name: "Select first day of week" })).toHaveTextContent("Not set (default Sunday)");
  expect(screen.getByRole("combobox", { name: "Select view mode" })).toHaveTextContent("Not set (default Comfortable)");
  expect(saveButton()).toBeDisabled();
  expect(writes).toEqual([]);
});

it("preserves legacy nulls and blanks on unrelated saves and repairs only the explicitly chosen fields", async () => {
  const { put, writes } = mount([settingsResponse(legacySettings)]);
  const updatedMode = { ...legacySettings, viewMode: "compact" };
  const repaired = { ...updatedMode, theme: "system", timezone: "Africa/Lusaka" };
  put.mockReturnValueOnce(settingsResponse(updatedMode)).mockReturnValueOnce(settingsResponse(repaired));

  expect(await screen.findByRole("combobox", { name: "Select display timezone" })).toHaveTextContent("Not set (default Africa/Lusaka)");
  expect(screen.getByRole("combobox", { name: "Select language and locale" })).toHaveTextContent("Not set (default en-US)");
  expect(screen.getByRole("combobox", { name: "Select date format" })).toHaveTextContent("Not set (default MM/DD/YYYY)");
  expect(saveButton()).toBeDisabled();
  await choose("Select view mode", "Compact (denser layout)");
  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  expect(writes.map(write => write.patch)).toEqual([{ viewMode: "compact" }]);
  expect(client.getQueryData(displaySettingsKey)).toEqual(updatedMode);
  expect(screen.getByRole("combobox", { name: "Select display timezone" })).toHaveTextContent("Not set");
  await waitFor(() => expect(saveButton()).toBeDisabled());

  await choose("Select theme preference", "System (follows OS preference)");
  await choose("Select display timezone", lusaka);
  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
  expect(writes.map(write => write.patch)).toEqual([{ viewMode: "compact" }, { theme: "system", timezone: "Africa/Lusaka" }]);
  expect(client.getQueryData(displaySettingsKey)).toEqual(repaired);
  expect(screen.getByRole("combobox", { name: "Select display timezone" })).toHaveTextContent(lusaka);
});

it.each([null, "  "])("rejects a repair acknowledgement that still stores timezone as %j", async timezone => {
  const { put, get, writes } = mount([settingsResponse(legacySettings), settingsResponse(legacySettings)]);
  put.mockReturnValueOnce(settingsResponse({ ...legacySettings, timezone }));
  await choose("Select display timezone", lusaka);
  fireEvent.click(saveButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("Display settings could not be verified.");
  expectNoEditor();
  expect(writes.map(write => write.patch)).toEqual([{ timezone: "Africa/Lusaka" }]);
  expect(toast.success).not.toHaveBeenCalled();
  expect(client.getQueryData(displaySettingsKey)).toEqual(legacySettings);

  fireEvent.click(screen.getByRole("button", { name: retryName }));
  expect(await screen.findByRole("combobox", { name: "Select display timezone" })).toHaveTextContent(lusaka);
  expect(get).toHaveBeenCalledTimes(2);
  expect(saveButton()).toBeEnabled();
});

it("does not offer IN as a new number-format choice", async () => {
  const { writes } = mount([settingsResponse({ ...savedSettings, numberFormat: "US", theme: "light-gray" })]);
  const user = userEvent.setup();
  expect(await screen.findByRole("combobox", { name: "Select theme preference" })).toHaveTextContent("Light Gray (Soft)");
  await user.click(await screen.findByRole("combobox", { name: "Select number format" }));
  expect(screen.getByRole("option", { name: /European style/ })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: /IN \(saved/ })).not.toBeInTheDocument();
  expect(writes).toEqual([]);
});

it("waits through an initial offline pause and admits only a deliberate online edit", async () => {
  onlineManager.setOnline(false);
  const { get, put, writes } = mount([settingsResponse(savedSettings)]);
  expect(await screen.findByRole("status")).toHaveTextContent("Waiting for a connection to load display settings.");
  expectNoEditor();
  expect(get).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  await screen.findByRole("combobox", { name: "Select theme preference" });
  expect(writes).toEqual([]);
  await choose("Select first day of week", "Thursday");
  put.mockReturnValueOnce(settingsResponse({ ...savedSettings, firstDayOfWeek: "Thursday" }));
  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Display settings updated successfully"));
  expect(writes).toEqual([{ patch: { firstDayOfWeek: "Thursday" }, subject: "owner", csrf: "display-test-csrf" }]);
  expect(client.getQueryData(displaySettingsKey)).toEqual({ ...savedSettings, firstDayOfWeek: "Thursday" });
  await waitFor(() => expect(saveButton()).toBeDisabled());
});

it("keeps the first choice delivered while a same-actor refresh is applying", async () => {
  const { put, writes } = mount([settingsResponse(savedSettings)]);
  const refreshed = { ...savedSettings, locale: "en-GB" };
  const confirmed = { ...refreshed, theme: "dark" };
  put.mockReturnValueOnce(settingsResponse(confirmed));

  await userEvent.click(await screen.findByRole("combobox", { name: "Select theme preference" }));
  const darkOption = await screen.findByRole("option", { name: "Dark" });
  afterDisplayHydration = locale => {
    if (locale !== refreshed.locale) return;
    afterDisplayHydration = undefined;
    fireEvent.keyDown(darkOption, { key: "Enter" });
  };
  act(() => { client.setQueryData(displaySettingsKey, refreshed); });

  await waitFor(() => expect(screen.getByRole("combobox", { name: "Select language and locale" })).toHaveTextContent("English (UK)"));
  expect(afterDisplayHydration).toBeUndefined();
  expect(theme()).toHaveTextContent("Dark");
  expect(saveButton()).toBeEnabled();
  expect(writes).toEqual([]);

  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Display settings updated successfully"));
  expect(writes).toEqual([{ patch: { theme: "dark" }, subject: "owner", csrf: "display-test-csrf" }]);
  expect(client.getQueryData(displaySettingsKey)).toEqual(confirmed);
  await waitFor(() => expect(saveButton()).toBeDisabled());
});

it("keeps an actual theme edit through a dashboard refresh and preserves the latest unrelated fields", async () => {
  const response = Promise.withResolvers<Response>();
  const { put, writes } = mount([settingsResponse(savedSettings)]);
  put.mockReturnValueOnce(response.promise);
  await choose("Select theme preference", "Dark");
  const firstLayout = { ...savedSettings.dashboardWidgets, version: 2 };
  act(() => { client.setQueryData(displaySettingsKey, { ...savedSettings, dashboardWidgets: firstLayout, locale: "en-GB" }); });
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Select language and locale" })).toHaveTextContent("English (UK)"));
  expect(theme()).toHaveTextContent("Dark");

  const form = saveButton().closest("form")!;
  fireEvent.click(saveButton());
  fireEvent.submit(form);
  await waitFor(() => expect(writes).toHaveLength(1));
  const latestLayout = { ...firstLayout, version: 3 };
  act(() => { client.setQueryData(displaySettingsKey, { ...savedSettings, dashboardWidgets: latestLayout, locale: "en-GB" }); });
  await act(async () => { response.resolve(settingsResponse({ ...savedSettings, theme: "dark" })); });

  await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Display settings updated successfully"));
  expect(writes).toEqual([{ patch: { theme: "dark" }, subject: "owner", csrf: "display-test-csrf" }]);
  expect(client.getQueryData(displaySettingsKey)).toEqual({ ...savedSettings, theme: "dark", locale: "en-GB", dashboardWidgets: latestLayout });
  expect(theme()).toHaveTextContent("Dark");
});

it.each([
  { name: "an HTTP failure", reply: () => new Response(null, { status: 503 }) },
  { name: "an unsuccessful envelope", reply: () => Response.json({ success: false, data: { settings: { ...savedSettings, theme: "dark" } } }) },
  { name: "a wrong subject", reply: () => settingsResponse({ ...savedSettings, theme: "dark", userId: "another" }) },
  { name: "an incomplete acknowledgement", reply: () => settingsResponse({ userId: "owner", theme: "dark" }) },
  { name: "an opposite acknowledgement", reply: () => settingsResponse(savedSettings) },
])("rejects $name and preserves the draft through a real GET and retry", async ({ reply }) => {
  const { put, get, writes } = mount([settingsResponse(savedSettings), settingsResponse(savedSettings)]);
  put.mockReturnValueOnce(reply()).mockReturnValueOnce(settingsResponse({ ...savedSettings, theme: "dark" }));
  await choose("Select theme preference", "Dark");
  fireEvent.click(saveButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("Display settings could not be verified.");
  expectNoEditor();
  expect(writes).toHaveLength(1);
  expect(get).toHaveBeenCalledTimes(1);
  expect(toast.success).not.toHaveBeenCalled();
  expect(client.getQueryData(displaySettingsKey)).toEqual(savedSettings);

  fireEvent.click(screen.getByRole("button", { name: retryName }));
  expect(await screen.findByRole("combobox", { name: "Select theme preference" })).toHaveTextContent("Dark");
  expect(get).toHaveBeenCalledTimes(2);
  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Display settings updated successfully"));
  expect(writes.map(write => write.patch)).toEqual([{ theme: "dark" }, { theme: "dark" }]);
});

it("retires a held CSRF save during disconnect and needs a new Save after reconnect", async () => {
  const held = Promise.withResolvers<Response>();
  const { token, put, writes } = mount([settingsResponse(savedSettings)]);
  token.mockReturnValueOnce(held.promise);
  put.mockReturnValueOnce(settingsResponse({ ...savedSettings, theme: "dark" }));
  await choose("Select theme preference", "Dark");
  fireEvent.click(saveButton());
  await waitFor(() => expect(token).toHaveBeenCalledTimes(1));
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    held.resolve(csrfResponse());
  });
  await waitFor(() => expect(saveButton()).toBeEnabled());
  expect(writes).toEqual([]);
  expect(toast.success).not.toHaveBeenCalled();
  expect(theme()).toHaveTextContent("Dark");

  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Display settings updated successfully"));
  expect(writes).toEqual([{ patch: { theme: "dark" }, subject: "owner", csrf: "display-test-csrf" }]);
});

it("keeps a genuine refresh of the original theme over a delayed, contradictory PUT reply", async () => {
  const heldPut = Promise.withResolvers<Response>();
  const { put, writes, get } = mount([settingsResponse(savedSettings), settingsResponse(savedSettings), settingsResponse(savedSettings)]);
  put.mockReturnValueOnce(heldPut.promise);
  await choose("Select theme preference", "Dark");
  fireEvent.click(saveButton());
  await waitFor(() => expect(writes).toHaveLength(1));

  await act(async () => { await client.invalidateQueries({ queryKey: displaySettingsKey, exact: true }); });
  expect(get).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(displaySettingsKey)).toEqual(savedSettings);
  await act(async () => { heldPut.resolve(settingsResponse({ ...savedSettings, theme: "dark" })); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Display settings could not be verified.");
  expect(client.getQueryData(displaySettingsKey)).toEqual(savedSettings);
  expect(toast.success).not.toHaveBeenCalled();
  expectNoEditor();

  fireEvent.click(screen.getByRole("button", { name: retryName }));
  expect(await screen.findByRole("combobox", { name: "Select theme preference" })).toHaveTextContent("Dark");
  expect(get).toHaveBeenCalledTimes(3);
  expect(writes).toEqual([{ patch: { theme: "dark" }, subject: "owner", csrf: "display-test-csrf" }]);
});

it("withholds a previous subject's settings and ignores that subject's late PUT reply", async () => {
  const other = { ...savedSettings, userId: "other", theme: "system" };
  const heldPut = Promise.withResolvers<Response>();
  const { put, unmount, writes } = mount([settingsResponse(savedSettings)]);
  const previousClient = client;
  put.mockReturnValueOnce(heldPut.promise);
  await choose("Select theme preference", "Dark");
  fireEvent.click(saveButton());
  await waitFor(() => expect(writes).toHaveLength(1));

  unmount();
  signIn(other.userId);
  const { get: getNewSettings, writes: newWrites } = mount([settingsResponse(other)]);
  expect(await screen.findByRole("combobox", { name: "Select theme preference" })).toHaveTextContent("System");
  expect(getNewSettings).toHaveBeenCalledTimes(1);
  await act(async () => { heldPut.resolve(settingsResponse({ ...savedSettings, theme: "dark" })); });
  await waitFor(() => expect(previousClient.isMutating()).toBe(0));
  expect(saveButton()).toBeDisabled();
  expect(theme()).toHaveTextContent("System");
  expect(client.getQueryData(displaySettingsKey)).toEqual(other);
  expect(previousClient.getQueryData(displaySettingsKey)).toEqual(savedSettings);
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
  expect(writes).toEqual([{ patch: { theme: "dark" }, subject: "owner", csrf: "display-test-csrf" }]);
  expect(newWrites).toEqual([]);
  previousClient.clear();
});
