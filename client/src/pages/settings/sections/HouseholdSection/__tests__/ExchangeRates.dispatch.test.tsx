import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { ExchangeRates } from "../components/ExchangeRates";
import { householdRatesKey } from "../components/useSaveExchangeRate";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/calendarZone", () => ({ useHouseholdCalendarToday: () => "2026-12-28" }));
vi.mock("@/hooks/use-settings", () => ({
  useHouseholdMembers: () => ({ data: [{ userId: "me", role: "owner" }], isError: false, isFetching: false, refetch: vi.fn() }),
  useProfile: () => ({ data: { id: "me" } }),
}));

const rosterKey = ["householdMembers"];
const generalKey = ["householdGeneral"];
const entry = { fromCurrency: "USD", toCurrency: "ZMW", rate: "27.50", date: "2026-12-28", validThrough: "2026-12-28" };
const stored = { fromCurrency: "USD", toCurrency: "ZMW", rate: "27.5", effectiveDate: "2026-12-28", validThrough: "2026-12-28" };
const token = () => Response.json({ csrfToken: "token" });
let client: QueryClient;
let writes: unknown[];
let csrf: ReturnType<typeof vi.fn<() => Promise<Response>>>;
let reply: () => Response;

beforeEach(() => {
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  activateOperationLifetime(createOperationLifetime({ subject: "me", household: "home" }));
  writes = [];
  csrf = vi.fn(async () => token());
  reply = () => Response.json({ success: true, data: stored }, { status: 201 });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/csrf-token") return csrf();
    if (init?.method !== "POST") return Response.json({ success: true, data: [] });
    writes.push(JSON.parse(String(init.body)));
    return reply();
  }));
});

afterEach(() => {
  cleanup();
  client.clear();
  retireOperationLifetime();
  clearCsrfToken();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
});

async function open() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(rosterKey, [{ userId: "me", role: "owner" }]);
  client.setQueryData(["profile"], { id: "me" });
  render(
    <QueryClientProvider client={client}>
      <ExchangeRates householdCurrency="ZMW" currencies={[{ code: "ZMW", name: "Zambian Kwacha" }, { code: "USD", name: "US Dollar" }]} />
    </QueryClientProvider>,
  );
  await screen.findByText("No rates saved yet.");
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("1 USD in ZMW"), "27.50");
  return user;
}
const askToSave = async (user: UserEvent) => {
  await waitFor(() => expect(screen.getByRole("button", { name: "Add rate" })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: "Add rate" }));
  return screen.findByRole("button", { name: "Save rate" });
};
const holdToken = () => {
  const held = Promise.withResolvers<Response>();
  csrf.mockImplementationOnce(() => held.promise);
  return held;
};

it("sends nothing after a disconnect until the member confirms the rate again", async () => {
  const held = holdToken();
  const user = await open();
  await user.click(await askToSave(user));
  await waitFor(() => expect(csrf).toHaveBeenCalledTimes(1));
  // The rate on its way is the one on screen: nothing can be retyped under it.
  for (const label of ["Currency", "1 USD in ZMW", "First day", "Last day"]) expect(screen.getByLabelText(label)).toBeDisabled();

  await act(async () => {
    onlineManager.setOnline(false);
    await client.invalidateQueries();
    onlineManager.setOnline(true);
    held.resolve(token());
  });
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The exchange rate was not saved", expect.anything()));
  expect(writes).toEqual([]);
  expect(screen.getByLabelText("1 USD in ZMW")).toHaveValue("27.50");
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

  await user.click(await askToSave(user));
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  expect(writes).toEqual([entry]);
  expect(screen.getByLabelText("1 USD in ZMW")).toHaveValue("");
});

it("withdraws an open confirmation when the connection drops", async () => {
  const user = await open();
  await askToSave(user);
  act(() => onlineManager.setOnline(false));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(screen.getByText("You're offline. Reconnect to add a rate.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add rate" })).toBeDisabled();

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(screen.getByRole("button", { name: "Add rate" })).toBeEnabled());
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(writes).toEqual([]);
});

it.each([
  ["the member stops being an owner or admin", () => client.setQueryData(rosterKey, [{ userId: "me", role: "member" }])],
  ["another rate takes those days", () => client.setQueryData(householdRatesKey("ZMW"), [{ ...entry, id: "other", rate: "26" }])],
])("sends nothing when %s before the request leaves", async (_case, change) => {
  const held = holdToken();
  const user = await open();
  await user.click(await askToSave(user));
  await waitFor(() => expect(csrf).toHaveBeenCalledTimes(1));
  await act(async () => {
    change();
    held.resolve(token());
  });
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The exchange rate was not saved", expect.anything()));
  expect(writes).toEqual([]);
  expect(screen.getByLabelText("1 USD in ZMW")).toHaveValue("27.50");
});

it.each([
  ["the household read is refused", () => client.fetchQuery({
    queryKey: generalKey, queryFn: () => Promise.reject(Object.assign(new Error("refused"), { status: 403 })),
  }).catch(() => undefined)],
  ["the household now uses another currency", () => client.setQueryData(generalKey, { household: { id: "home", currency: "USD" } })],
  ["the member leaves the page", () => cleanup()],
])("sends nothing when %s before the request leaves", async (_case, change) => {
  const held = holdToken();
  const user = await open();
  client.setQueryData(generalKey, { household: { id: "home", currency: "ZMW" } });
  await user.click(await askToSave(user));
  await waitFor(() => expect(csrf).toHaveBeenCalledTimes(1));
  await act(async () => { await change(); });
  await act(async () => { held.resolve(token()); });
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The exchange rate was not saved", {
    description: "The household settings changed or were closed first. Open them, then add the rate again.",
  }));
  expect(writes).toEqual([]);
});

it("does not say a rate is unsaved when the request timed out after it was sent", async () => {
  reply = () => Response.json({ success: false, error: { code: "TIMEOUT", message: "late" } }, { status: 408 });
  const user = await open();
  await user.click(await askToSave(user));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("We couldn't confirm whether the rate was saved", expect.anything()));
  expect(writes).toHaveLength(1);
});

it.each([
  ["another rate", { ...stored, rate: "27.05" }],
  ["no real number", { ...stored, rate: "27.50.99" }],
  ["another currency", { ...stored, fromCurrency: "EUR" }],
  ["other days", { ...stored, validThrough: "2026-12-29" }],
  ["nothing", undefined],
])("keeps the draft and claims no save when the reply confirms %s", async (_case, data) => {
  reply = () => Response.json({ success: true, data }, { status: 201 });
  const user = await open();
  await user.click(await askToSave(user));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("We couldn't confirm whether the rate was saved", expect.anything()));
  expect(writes).toHaveLength(1);
  expect(toast.success).not.toHaveBeenCalled();
  expect(screen.getByLabelText("1 USD in ZMW")).toHaveValue("27.50");
});
