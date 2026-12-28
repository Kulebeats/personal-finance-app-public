import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHousehold } from "@/hooks/use-settings";
import { apiCall, clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { EditHouseholdForm } from "../components/EditHouseholdForm";
import { readHouseholdGeneral } from "../household-general";

const id = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const generalKey = ["householdGeneral"] as const;
const householdKey = ["household"] as const;
const rosterKey = ["householdMembers"] as const;
const roster = [{ userId, name: "Synthetic owner", role: "owner", joinedAt: null }];
const initial = {
  household: { id, name: "Casa", currency: "ZMW", fiscalYearStartMonth: null, timeZone: "Africa/Lusaka" },
  preferences: { autoRolloverBudget: true },
};
const currencies = [{ code: "ZMW", name: "Kwacha", symbol: "K" }, { code: "USD", name: "Dollar", symbol: "$" }];
const months = [{ value: 1, label: "January" }, { value: 2, label: "February" }];
const reply = (data: unknown) => Response.json({ success: true, data });
const csrf = () => Response.json({ csrfToken: "synthetic-token" });
const save = () => screen.getByRole("button", { name: "Update Household" });
const name = () => screen.getByRole("textbox", { name: "Household Name" });
let client: QueryClient;
let wasOnline: boolean;
type Reply = () => Response | Promise<Response>;

function View() {
  useHousehold();
  const { data } = useQuery({ queryKey: generalKey,
    queryFn: async () => readHouseholdGeneral(await apiCall<unknown>("/household/general"), id) });
  return data ? <EditHouseholdForm data={data} currencies={currencies} months={months} /> : null;
}

type MountOptions = {
  read?: Reply; token?: Reply; write?: Reply; role?: "owner" | "member";
};

function mount(options: MountOptions = {}) {
  const { read = vi.fn(() => reply(initial)), token = csrf, write = vi.fn(() => reply(initial)), role = "owner" } = options;
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  client.setQueryData(generalKey, initial);
  client.setQueryData(householdKey, initial);
  client.setQueryData(["profile"], { id: userId });
  client.setQueryData(rosterKey, roster.map(row => ({ ...row, role })));
  const puts: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/csrf-token") return token();
    if (url === "/api/household/general" && init?.method === "PUT") { puts.push(init); return write(); }
    if (url === "/api/household/general") return read();
    throw new Error(`Unexpected household editor request: ${url}`);
  }));
  render(<QueryClientProvider client={client}><View /></QueryClientProvider>);
  return { puts, read };
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime({ subject: userId, household: id }));
});
afterEach(() => {
  cleanup(); client?.clear(); retireOperationLifetime(); onlineManager.setOnline(wasOnline); vi.unstubAllGlobals();
});

it("sends only the edited name and rechecks both caches without applying an older household read", async () => {
  const oldRead = Promise.withResolvers<Response>();
  const refreshed = { ...initial, household: { ...initial.household, currency: "USD" } };
  const saved = { ...refreshed, household: { ...refreshed.household, name: "Casa nueva" } };
  const read = vi.fn(async () => reply(saved)).mockReturnValueOnce(oldRead.promise);
  const { puts } = mount({ read, write: vi.fn(() => reply({ household: saved.household })) });
  fireEvent.change(name(), { target: { value: "Casa nueva" } });
  act(() => {
    client.setQueryData(generalKey, refreshed);
    void client.refetchQueries({ queryKey: householdKey, exact: true });
  });
  expect(name()).toHaveValue("Casa nueva");
  expect(screen.getByRole("combobox", { name: "Select fiscal year start month" })).toHaveTextContent("January");
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Select primary currency" })).toHaveTextContent("USD"));
  fireEvent.click(save());

  await waitFor(() => expect(puts).toHaveLength(1));
  expect(JSON.parse(String(puts[0].body))).toEqual({ name: "Casa nueva" });
  expect(new Headers(puts[0].headers).get("x-csrf-token")).toBe("synthetic-token");
  expect(new Headers(puts[0].headers).get("x-capital-subject")).toBe(userId);
  expect(new Headers(puts[0].headers).get("x-capital-household")).toBe(id);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(client.getQueryData(householdKey)).toEqual(saved));
  await act(async () => oldRead.resolve(reply(initial)));
  expect(client.getQueryData(generalKey)).toEqual(readHouseholdGeneral({ success: true, data: saved }, id));
  expect(client.getQueryData(householdKey)).toEqual(saved);
  expect(save()).toBeDisabled();
});

it("lets a confirmed member view household settings without issuing a write", () => {
  const { puts } = mount({ role: "member" });
  expect(screen.getByText("Only owners and admins can update household settings.")).toBeVisible();
  expect(name()).toHaveValue("Casa");
  expect(name()).toBeDisabled();
  expect(save()).toBeDisabled();
  fireEvent.submit(name().closest("form")!);
  expect(puts).toHaveLength(0);
});

it("reacts to a paused roster and its recovery even when the members are identical", async () => {
  const { puts } = mount();
  const query = client.getQueryCache().find({ queryKey: rosterKey, exact: true })!;
  const acceptedRoster = query.state.data;
  expect(name()).toBeEnabled();

  act(() => query.setState({ fetchStatus: "paused" }));
  await waitFor(() => expect(name()).toBeDisabled());
  expect(query.state.data).toBe(acceptedRoster);
  act(() => query.setState({ fetchStatus: "idle" }));
  await waitFor(() => expect(name()).toBeEnabled());
  expect(query.state.data).toBe(acceptedRoster);
  expect(puts).toHaveLength(0);
});

it("shows an existing CAD currency while excluding it from a rename patch", async () => {
  const cad = { ...initial, household: { ...initial.household, currency: "CAD" } };
  const saved = { ...cad, household: { ...cad.household, name: "Casa nueva" } };
  const { puts } = mount({ read: vi.fn(() => reply(saved)), write: vi.fn(() => reply({ household: saved.household })) });
  act(() => client.setQueryData(generalKey, cad));
  const currency = () => screen.getByRole("combobox", { name: "Select primary currency" });
  await waitFor(() => expect(currency()).toHaveTextContent("CAD"));

  fireEvent.change(name(), { target: { value: "   " } });
  expect(save()).toBeDisabled();
  fireEvent.submit(name().closest("form")!);
  expect(puts).toHaveLength(0);
  fireEvent.change(name(), { target: { value: "Casa nueva" } });
  fireEvent.keyDown(currency(), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: /Dollar/ }));
  await waitFor(() => expect(currency()).toHaveTextContent("USD"));
  fireEvent.keyDown(currency(), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "CAD" }));
  await waitFor(() => expect(currency()).toHaveTextContent("CAD"));
  fireEvent.click(save());
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(JSON.parse(String(puts[0].body))).toEqual({ name: "Casa nueva" });
});

it("keeps the name draft after a ledger refusal and retries without the rejected currency", async () => {
  const saved = { ...initial, household: { ...initial.household, name: "Draft name" } };
  const write = vi.fn(() => reply({ household: saved.household })).mockImplementationOnce(() => Response.json({
    success: false, error: { code: "LEDGER_NOT_EMPTY", message: "Internal ledger details" },
  }, { status: 409 }));
  const { puts } = mount({ read: vi.fn(() => reply(saved)), write });
  fireEvent.change(name(), { target: { value: "Draft name" } });
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Select primary currency" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: /Dollar/ }));
  fireEvent.click(save());

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The household currency cannot be changed after transactions have been recorded.",
  );
  expect(screen.queryByText("Internal ledger details")).not.toBeInTheDocument();
  expect(name()).toHaveValue("Draft name");
  expect(screen.getByRole("combobox", { name: "Select primary currency" })).toHaveTextContent("ZMW");
  expect(JSON.parse(String(puts[0].body))).toEqual({ name: "Draft name", currency: "USD" });
  await waitFor(() => expect(save()).toBeEnabled());
  fireEvent.click(save());
  await waitFor(() => expect(puts).toHaveLength(2));
  expect(JSON.parse(String(puts[1].body))).toEqual({ name: "Draft name" });
});

it.each([
  { outcome: "confirmed", expectedCurrency: "USD" },
  { outcome: "lost", expectedCurrency: null },
  { outcome: "superseded", expectedCurrency: null },
  { outcome: "general invalidated", expectedCurrency: null },
  { outcome: "household invalidated", expectedCurrency: null },
] as const)("does not expose the old currency after a $outcome currency PUT and failed readback", async ({
  outcome, expectedCurrency,
}) => {
  const held = Promise.withResolvers<Response>();
  const acknowledgement = Promise.withResolvers<Response>();
  const later = { ...initial, household: { ...initial.household, currency: "CAD", timeZone: "Africa/Nairobi" } };
  const { puts, read } = mount({
    read: vi.fn(() => held.promise.then(response => response.clone())),
    write: vi.fn(async () => {
      if (outcome === "lost") throw new TypeError("Private transport details");
      if (outcome !== "confirmed") return acknowledgement.promise;
      return reply({ household: { ...initial.household, currency: "USD" } });
    }),
  });
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Select primary currency" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: /Dollar/ }));
  fireEvent.click(save());
  if (outcome !== "confirmed" && outcome !== "lost") {
    await waitFor(() => expect(puts).toHaveLength(1));
    await act(async () => {
      if (outcome === "superseded") client.setQueryData(householdKey, later);
      else await client.invalidateQueries({
        queryKey: outcome === "general invalidated" ? generalKey : householdKey, exact: true, refetchType: "none",
      });
      expect(read).not.toHaveBeenCalled();
      acknowledgement.resolve(reply({ household: { ...initial.household, currency: "USD" } }));
    });
  }

  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(puts).toHaveLength(1);
  expect(JSON.parse(String(puts[0].body))).toEqual({ currency: "USD" });
  const lastRead = outcome === "superseded" ? later : initial;
  const safeHousehold = { ...lastRead, household: { ...lastRead.household, currency: expectedCurrency } };
  expect(client.getQueryState(householdKey)?.fetchStatus).toBe("fetching");
  expect(client.getQueryData(householdKey)).toEqual(safeHousehold);

  await act(async () => held.resolve(Response.json({ error: { message: "Unavailable" } }, { status: 503 })));
  await waitFor(() => expect(client.getQueryState(householdKey)?.status).toBe("error"));
  expect(client.getQueryData(householdKey)).toEqual(safeHousehold);
  expect(save()).toBeDisabled();
  expect(puts).toHaveLength(1);
});

it("keeps an edit visible when the same field changes and refuses to submit it silently", async () => {
  const { puts } = mount();
  fireEvent.change(name(), { target: { value: "Draft name" } });
  const changed = { ...initial, household: { ...initial.household, name: "Other saved name" } };
  act(() => { client.setQueryData(generalKey, changed); });

  expect(await screen.findByText(/settings you edited changed/i)).toBeVisible();
  expect(name()).toHaveValue("Draft name");
  expect(save()).toBeDisabled();
  fireEvent.submit(name().closest("form")!);
  expect(puts).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Use latest values" }));
  expect(name()).toHaveValue("Other saved name");
  expect(save()).toBeDisabled();
});

it.each([
  { changed: "connection", copy: /connection/i },
  { changed: "authority", copy: /access/i },
  { changed: "settings", copy: /settings changed/i },
  { changed: "read refusal", copy: /settings changed/i },
] as const)("retires an edit when $changed changes during CSRF preparation", async ({ changed, copy }) => {
  const held = Promise.withResolvers<Response>();
  const token = vi.fn(() => held.promise);
  const read = vi.fn(() => reply(initial)).mockReturnValueOnce(Response.json({
    success: false, error: { code: "FORBIDDEN" },
  }, { status: 403 }));
  const { puts } = mount({ token, read });
  fireEvent.change(name(), { target: { value: "Draft name" } });
  fireEvent.click(save());
  await waitFor(() => expect(token).toHaveBeenCalledOnce());

  await act(async () => {
    if (changed === "connection") {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    } else if (changed === "authority") {
      client.setQueryData(rosterKey, [{ ...roster[0], role: "member" }]);
      client.setQueryData(rosterKey, roster);
    } else if (changed === "settings") {
      client.setQueryData(generalKey, { ...initial, household: { ...initial.household, name: "Changed" } });
      client.setQueryData(generalKey, initial);
    } else {
      await client.refetchQueries({ queryKey: generalKey, exact: true });
      expect(client.getQueryState(generalKey)?.error).toMatchObject({ status: 403 });
      await client.refetchQueries({ queryKey: generalKey, exact: true });
      expect(client.getQueryState(generalKey)?.status).toBe("success");
    }
    held.resolve(csrf());
  });
  expect(await screen.findByRole("alert")).toHaveTextContent(copy);
  expect(name()).toHaveValue("Draft name");
  expect(puts).toHaveLength(0);
});

it.each(["lost reply", "wrong household"] as const)("rechecks both reads after %s without retrying the PUT", async failure => {
  const readback = Promise.withResolvers<Response>();
  const { puts, read } = mount({
    read: vi.fn(() => readback.promise.then(response => response.clone())),
    write: vi.fn(async () => {
      if (failure === "lost reply") throw new TypeError("Internal network details");
      return reply({ household: { ...initial.household, id: userId, name: "Draft name" } });
    }),
  });
  fireEvent.change(name(), { target: { value: "Draft name" } });
  fireEvent.click(save());
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  expect(screen.queryByText(/Internal network details/)).not.toBeInTheDocument();
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(save()).toBeDisabled());
  expect(puts).toHaveLength(1);

  await act(async () => readback.resolve(reply(initial)));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(name()).toHaveValue("Draft name");
  expect(puts).toHaveLength(1);
});
