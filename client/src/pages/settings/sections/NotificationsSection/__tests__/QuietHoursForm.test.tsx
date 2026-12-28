import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { QuietHoursForm } from "../QuietHoursForm";
import { quietHoursKey, type QuietHours } from "../useQuietHours";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const saved: QuietHours = { enabled: false, startTime: "22:00", endTime: "07:00", timezone: "Africa/Lusaka" };
const reply = (data: unknown) => Response.json({ success: true, data });
const refusal = (status: number) => Response.json({ success: false, error: { code: "REFUSED", message: "raw server text" } }, { status });

let client: QueryClient;
let wasOnline: boolean;

function mount(reads: Array<Response | Promise<Response>>) {
  const get = vi.fn(async () => {
    const next = reads.shift();
    if (!next) throw new Error("Unexpected quiet hours GET");
    return next;
  });
  const put = vi.fn((body: QuietHours): Response | Promise<Response> => reply(body));
  const token = vi.fn((): Response | Promise<Response> => Response.json({ csrfToken: "quiet-hours-csrf" }));
  const subjects: Array<string | null> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/csrf-token") return token();
    if (String(input) !== "/api/notifications/quiet-hours") throw new Error(`Unexpected request: ${String(input)}`);
    if ((init?.method ?? "GET") === "GET") return get();
    if (init?.method !== "PUT") throw new Error(`Unexpected method: ${init?.method}`);
    subjects.push(new Headers(init?.headers).get("x-capital-subject"));
    return put(JSON.parse(String(init?.body)));
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const { unmount } = render(<QueryClientProvider client={client}><QuietHoursForm /></QueryClientProvider>);
  return { get, put, token, subjects, unmount };
}

const saveButton = () => screen.getByRole("button", { name: "Save quiet hours" });
const start = () => screen.getByLabelText("Start time");
const end = () => screen.getByLabelText("End time");
const zone = () => screen.getByRole("combobox", { name: "Time zone for quiet hours" });
const enabled = () => screen.getByRole("switch", { name: "Use quiet hours" });
const setTime = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
const reread = () => act(async () => { await client.refetchQueries({ queryKey: quietHoursKey }); });
const ready = () => screen.findByRole("button", { name: "Save quiet hours" });

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.clearAllMocks();
  activateOperationLifetime(createOperationLifetime({ subject: "owner" }));
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(wasOnline);
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it("shows the saved hours and sends all four fields once for the signed-in user", async () => {
  const { put, subjects } = mount([reply(saved)]);
  await ready();
  expect(enabled()).not.toBeChecked();
  expect(start()).toHaveValue("22:00");
  expect(end()).toHaveValue("07:00");
  expect(zone()).toHaveTextContent("Lusaka, Zambia");
  expect(screen.getByText("These hours run overnight and end the next day.")).toBeInTheDocument();
  expect(saveButton()).toBeDisabled();

  fireEvent.click(enabled());
  setTime(start(), "21:30");
  fireEvent.click(saveButton());
  fireEvent.click(screen.getByRole("button", { name: /Sav/ }));

  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Quiet hours saved"));
  expect(put.mock.calls).toEqual([[{ enabled: true, startTime: "21:30", endTime: "07:00", timezone: "Africa/Lusaka" }]]);
  expect(subjects).toEqual(["owner"]);
  expect(enabled()).toBeChecked();
  expect(start()).toHaveValue("21:30");
  expect(saveButton()).toBeDisabled();
});

it("keeps a saved zone that is not in the list until the user picks another", async () => {
  const legacy = { ...saved, timezone: "Africa/Lubumbashi" };
  const { put } = mount([reply(legacy)]);
  await ready();
  expect(zone()).toHaveTextContent("Africa/Lubumbashi");
  fireEvent.click(enabled());
  fireEvent.click(saveButton());
  await waitFor(() => expect(put).toHaveBeenCalledWith({ ...legacy, enabled: true }));
  await waitFor(() => expect(saveButton()).toBeDisabled());
  await waitFor(() => expect(zone()).toBeEnabled());

  const user = userEvent.setup();
  await user.click(zone());
  await user.click(await screen.findByRole("option", { name: "UTC+02:00 Lusaka, Zambia" }));
  fireEvent.click(saveButton());
  await waitFor(() => expect(put).toHaveBeenLastCalledWith({ ...legacy, enabled: true, timezone: "Africa/Lusaka" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
});

it("shows an unlisted zone saved on another device without treating it as a choice made here", async () => {
  mount([reply(saved), reply({ ...saved, timezone: "Africa/Lubumbashi" })]);
  await ready();
  await reread();
  await waitFor(() => expect(zone()).toHaveTextContent("Africa/Lubumbashi"));
  expect(saveButton()).toBeDisabled();
});

it.each([
  { name: "equal times", time: "07:00", message: "The start and end times must be different." },
  { name: "an empty time", time: "", message: "Enter a start time and an end time." },
])("refuses $name before sending", async ({ time, message }) => {
  const { put, token } = mount([reply(saved)]);
  await ready();
  setTime(start(), time);
  expect(screen.getByRole("alert")).toHaveTextContent(message);
  expect(start()).toHaveAccessibleDescription(message);
  expect(saveButton()).toBeDisabled();
  fireEvent.submit(saveButton().closest("form")!);
  expect(token).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it.each([
  { name: "a refused read", first: () => refusal(503) },
  { name: "a reply with a missing field", first: () => reply({ ...saved, timezone: undefined }) },
  { name: "a reply with an impossible time", first: () => reply({ ...saved, startTime: "25:00" }) },
])("offers no default hours to save after $name", async ({ first }) => {
  const { get, put } = mount([first(), reply(saved)]);
  expect(await screen.findByRole("alert")).toHaveTextContent("Your saved quiet hours could not be loaded.");
  expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save quiet hours" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry loading quiet hours" }));
  await ready();
  expect(start()).toHaveValue("22:00");
  expect(get).toHaveBeenCalledTimes(2);
  expect(put).not.toHaveBeenCalled();
});

it("keeps the user's choices but blocks saving after a later read fails", async () => {
  const { put } = mount([reply(saved), refusal(503), reply({ ...saved, endTime: "06:00" })]);
  await ready();
  setTime(start(), "21:00");
  await act(async () => { await client.refetchQueries({ queryKey: quietHoursKey }); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Your saved quiet hours could not be loaded.");
  expect(start()).toHaveValue("21:00");
  expect(saveButton()).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: "Retry loading quiet hours" }));
  await waitFor(() => expect(saveButton()).toBeEnabled());
  expect(end()).toHaveValue("06:00");
  fireEvent.click(saveButton());
  await waitFor(() => expect(put).toHaveBeenCalledWith({ ...saved, startTime: "21:00", endTime: "06:00" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
});

it("does not send a save on its own after the connection returns", async () => {
  const { put, token } = mount([reply(saved)]);
  const gate = Promise.withResolvers<Response>();
  token.mockReturnValueOnce(gate.promise);
  await ready();
  fireEvent.click(enabled());
  fireEvent.click(saveButton());
  await waitFor(() => expect(token).toHaveBeenCalled());

  act(() => { onlineManager.setOnline(false); });
  expect(screen.getByText("You’re offline. Reconnect to save your quiet hours.")).toBeInTheDocument();
  act(() => { onlineManager.setOnline(true); });
  await act(async () => { gate.resolve(Response.json({ csrfToken: "late" })); });

  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
    "Your quiet hours were not saved", { description: "The connection dropped. Reconnect, then save again." }));
  expect(put).not.toHaveBeenCalled();
  expect(enabled()).toBeChecked();
  expect(saveButton()).toBeEnabled();
});

it("does not overwrite hours that changed while the save was being prepared", async () => {
  const { put, token } = mount([reply(saved), reply({ ...saved, timezone: "Asia/Dubai" })]);
  const gate = Promise.withResolvers<Response>();
  token.mockReturnValueOnce(gate.promise);
  await ready();
  fireEvent.click(enabled());
  fireEvent.click(saveButton());
  await waitFor(() => expect(token).toHaveBeenCalled());
  await act(async () => { await client.refetchQueries({ queryKey: quietHoursKey }); });
  await act(async () => { gate.resolve(Response.json({ csrfToken: "late" })); });

  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Your quiet hours were not saved", expect.anything()));
  expect(put).not.toHaveBeenCalled();
  expect(zone()).toHaveTextContent("Dubai");
  expect(enabled()).toBeChecked();
});

it("keeps the choices and hides the server's own text after a refusal", async () => {
  const { get, put } = mount([reply(saved)]);
  put.mockReturnValueOnce(refusal(400));
  await ready();
  setTime(end(), "05:00");
  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Your quiet hours were not saved", expect.anything()));
  expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain("raw server text");
  expect(end()).toHaveValue("05:00");
  await waitFor(() => expect(saveButton()).toBeEnabled());
  expect(put).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(1);
  expect(toast.success).not.toHaveBeenCalled();
});

it.each([
  { name: "the server fails", answer: () => refusal(500) },
  { name: "the reply shows other hours", answer: () => reply(saved) },
])("rereads the saved hours when $name, without claiming success", async ({ answer }) => {
  const stored = { ...saved, enabled: true };
  const changedElsewhere = { ...stored, enabled: false };
  const { get, put } = mount([reply(saved), reply(stored), reply(changedElsewhere)]);
  put.mockReturnValueOnce(answer());
  await ready();
  fireEvent.click(enabled());
  fireEvent.click(saveButton());
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
    "We couldn't confirm whether your quiet hours were saved", expect.anything()));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(client.getQueryData(quietHoursKey)).toEqual(stored));
  expect(put).toHaveBeenCalledTimes(1);
  expect(toast.success).not.toHaveBeenCalled();
  // The save had landed: nothing is left to send, and nothing left to hide a later change made elsewhere.
  expect(saveButton()).toBeDisabled();
  await reread();
  await waitFor(() => expect(enabled()).not.toBeChecked());
  setTime(start(), "21:00");
  fireEvent.click(saveButton());
  await waitFor(() => expect(put).toHaveBeenLastCalledWith({ ...changedElsewhere, startTime: "21:00" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
});

it("does not let a choice that was changed back hide a later change made elsewhere", async () => {
  mount([reply(saved), reply({ ...saved, enabled: true })]);
  await ready();
  fireEvent.click(enabled());
  fireEvent.click(enabled());
  expect(enabled()).not.toBeChecked();
  await reread();
  await waitFor(() => expect(enabled()).toBeChecked());
  expect(saveButton()).toBeDisabled();
});

it("sends nothing when the user leaves the screen before the request is ready", async () => {
  const { put, token, unmount } = mount([reply(saved)]);
  const gate = Promise.withResolvers<Response>();
  token.mockReturnValueOnce(gate.promise);
  await ready();
  fireEvent.click(enabled());
  fireEvent.click(saveButton());
  await waitFor(() => expect(token).toHaveBeenCalled());
  unmount();
  await act(async () => { gate.resolve(Response.json({ csrfToken: "late" })); });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(put).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
});

it.each([
  { name: "is refused", during: () => refusal(403), after: () => refusal(403), saves: false },
  { name: "shows other hours that are still stored", during: () => reply({ ...saved, endTime: "05:00" }), after: () => reply({ ...saved, endTime: "05:00" }), saves: false },
  { name: "was answered just before the save", during: () => reply(saved), after: () => reply({ ...saved, enabled: true }), saves: true },
])("reads again before claiming a save when a read during it $name", async ({ during, after, saves }) => {
  const { get, put } = mount([reply(saved), during(), after(), after()]);
  const gate = Promise.withResolvers<Response>();
  put.mockReturnValueOnce(gate.promise);
  await ready();
  fireEvent.click(enabled());
  fireEvent.click(saveButton());
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  await reread();
  await act(async () => { gate.resolve(reply({ ...saved, enabled: true })); });

  await waitFor(() => expect(saves ? toast.success : toast.error).toHaveBeenCalledTimes(1));
  expect(saves ? toast.error : toast.success).not.toHaveBeenCalled();
  expect(get.mock.calls.length).toBeGreaterThanOrEqual(3);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(client.getQueryState(quietHoursKey)?.status).toBe(during().status === 403 ? "error" : "success");
  expect(enabled()).toBeChecked();
  expect(put).toHaveBeenCalledTimes(1);
});
