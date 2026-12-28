import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import { ExchangeRates } from "../components/ExchangeRates";

const mocks = vi.hoisted(() => ({ apiCall: vi.fn(), role: "owner" }));
let client: QueryClient;
vi.mock("@/lib/api", () => ({ apiCall: mocks.apiCall }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/calendarZone", () => ({ useHouseholdCalendarToday: () => "2026-12-28" }));
vi.mock("@/hooks/use-settings", () => ({
  useHouseholdMembers: () => ({ data: [{ userId: "me", role: mocks.role }], isError: false, isFetching: false, refetch: vi.fn() }),
  useProfile: () => ({ data: { id: "me" } }),
}));

const december = {
  id: "saved", fromCurrency: "USD", toCurrency: "ZMW", rate: "27.10", date: "2026-12-01", validThrough: "2026-12-15", scope: "household",
};
const currencies = [{ code: "ZMW", name: "Zambian Kwacha" }, { code: "USD", name: "US Dollar" }];

function open() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["householdMembers"], [{ userId: "me", role: mocks.role }]);
  client.setQueryData(["profile"], { id: "me" });
  render(<QueryClientProvider client={client}><ExchangeRates householdCurrency="ZMW" currencies={currencies} /></QueryClientProvider>);
  return userEvent.setup();
}
type BeforeSend = (phase: "send") => void;
/** The server's answer to a save: the stored row, whose first day is named effectiveDate. */
const storedReply = (init: RequestInit) => {
  const { date: effectiveDate, ...row } = JSON.parse(String(init.body));
  return { success: true, data: { ...row, effectiveDate } };
};
const posts = () => mocks.apiCall.mock.calls.filter(([, init]) => init?.method === "POST");

beforeEach(() => {
  mocks.role = "owner";
  vi.mocked(toast.error).mockClear();
  mocks.apiCall.mockReset().mockImplementation(async (_path: string, init?: RequestInit) => init ? storedReply(init) : { data: [december] });
});

it("saves a household rate only after the owner confirms it, then reads the list again", async () => {
  const user = open();
  expect(await screen.findByText("1 USD = 27.10 ZMW")).toBeInTheDocument();
  expect(mocks.apiCall).toHaveBeenCalledWith("/investments/fx-rates?scope=household&to=ZMW");

  await user.type(screen.getByLabelText("1 USD in ZMW"), "27.50");
  await user.click(screen.getByRole("button", { name: "Add rate" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent("1 USD = 27.50 ZMW on Dec 28, 2026. A saved rate can't be changed or removed.");
  expect(posts()).toHaveLength(0);

  await user.click(within(dialog).getByRole("button", { name: "Save rate" }));
  await waitFor(() => expect(mocks.apiCall).toHaveBeenCalledTimes(3));
  expect(posts()).toHaveLength(1);
  expect(JSON.parse(posts()[0][1].body)).toEqual({
    fromCurrency: "USD", toCurrency: "ZMW", rate: "27.50", date: "2026-12-28", validThrough: "2026-12-28",
  });
});

it.each([
  ["0", "2026-12-28", "Enter a rate above zero"],
  ["27,50", "2026-12-28", "Enter a rate above zero"],
  ["27.50", "2026-12-10", "You already have a USD rate from Dec 1, 2026 to Dec 15, 2026"],
])("explains why %s from %s can't be saved", async (rate, firstDay, reason) => {
  const user = open();
  await screen.findByText("1 USD = 27.10 ZMW");
  await user.type(screen.getByLabelText("1 USD in ZMW"), rate);
  const first = screen.getByLabelText("First day");
  await user.clear(first);
  await user.type(first, firstDay);
  await user.click(screen.getByRole("button", { name: "Add rate" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(reason);
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(posts()).toHaveLength(0);
});

it("leaves out the market rates that a server from before this screen also lists", async () => {
  const market = { ...december, id: "market", rate: "26.00", date: "2026-12-20", validThrough: null, scope: "shared" };
  mocks.apiCall.mockImplementation(async () => ({ data: [december, market] }));
  open();
  expect(await screen.findByText("1 USD = 27.10 ZMW")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
});

it("closes the confirmation and stops adding when the saved rates can no longer be read", async () => {
  const user = open();
  await screen.findByText("1 USD = 27.10 ZMW");
  await user.type(screen.getByLabelText("1 USD in ZMW"), "27.50");
  await user.click(screen.getByRole("button", { name: "Add rate" }));
  await screen.findByRole("alertdialog");

  mocks.apiCall.mockRejectedValue(Object.assign(new Error("refused"), { status: 403 }));
  await act(() => client.invalidateQueries());

  expect(await screen.findByText("Your saved rates could not be loaded.")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(screen.queryByText("1 USD = 27.10 ZMW")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add rate" })).toBeDisabled();
  expect(posts()).toHaveLength(0);
});

it.each([
  ["a lost reply", new TypeError("Failed to fetch"), "We couldn't confirm whether the rate was saved"],
  ["a refusal", Object.assign(new Error("overlap"), { status: 409, code: "CONFLICT" }), "The exchange rate was not saved"],
])("says what is known after %s", async (_case, failure, title) => {
  const user = open();
  await screen.findByText("1 USD = 27.10 ZMW");
  mocks.apiCall.mockImplementation(async (_path: string, init?: RequestInit, _stepUp?: boolean, _csrf?: boolean, _operation?: unknown, beforeSend?: BeforeSend) => {
    if (init) {
      beforeSend?.("send");
      throw failure;
    }
    return { data: [december] };
  });
  await user.type(screen.getByLabelText("1 USD in ZMW"), "27.50");
  await user.click(screen.getByRole("button", { name: "Add rate" }));
  await user.click(await screen.findByRole("button", { name: "Save rate" }));

  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(title, expect.anything()));
});

it("shows a member the saved rates without the form", async () => {
  mocks.role = "member";
  open();
  expect(await screen.findByText("1 USD = 27.10 ZMW")).toBeInTheDocument();
  expect(screen.getByText("Only owners and admins can add a rate.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add rate" })).not.toBeInTheDocument();
});
