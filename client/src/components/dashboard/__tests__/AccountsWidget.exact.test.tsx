/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { accountKeys } from "@/hooks/useAccounts";
import type { Account } from "@/lib/api";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import AccountsWidget from "../AccountsWidget";

const identity = { subject: "accounts-widget-viewer", household: "accounts-widget-household" };
const endpoint = "/api/accounts";
const settingsEndpoint = "/api/settings/display";
const listKey = accountKeys.list();
const privateDiagnostic = "Private synthetic account list diagnostic";

type WireAccount = Omit<Account, "currency" | "isAsset"> & { currency?: string | null; isAsset?: boolean | null };

function account(fields: Partial<WireAccount> & Pick<Account, "id" | "name">): WireAccount {
  return {
    householdId: identity.household, type: "checking", currency: "USD", balance: "0.00", initialBalance: "0.00",
    isAsset: true, isPrivate: false, isHidden: false, isArchived: false, displayOrder: 0,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...fields,
  };
}

const balances = [
  account({ id: "card", name: "Household card", type: "credit", isAsset: false, balance: "200.25", currency: "ZMW" }),
  account({ id: "overpaid", name: "Overpaid card", type: "credit", isAsset: false, balance: "-30.75", displayOrder: 1 }),
  account({ id: "overdraft", name: "Checking overdraft", balance: "-12.40", displayOrder: 2 }),
  account({ id: "cleared", name: "Cleared card", type: "credit", isAsset: false, displayOrder: 3 }),
  account({ id: "truck-loan", name: "Truck loan", type: "loan", isAsset: false, balance: "51.50", displayOrder: 4 }),
  account({ id: "sixth", name: "Sixth account", balance: "500.00", displayOrder: 5 }),
];
const propertyName = "PropertyWithALongUnbrokenAccountName";
const valuations = [
  account({ id: "property", name: propertyName, type: "real_estate", balance: "19.00", estimatedValue: "9999999999999.93" }),
  account({ id: "vehicle", name: "Family vehicle", type: "vehicle", balance: "32.00", estimatedValue: "4510.40",
    currency: "ZMW", displayOrder: 1 }),
  account({ id: "no-unit", name: "Legacy account", currency: undefined, balance: "42.50", displayOrder: 2 }),
  account({ id: "no-amount", name: "Invalid balance", balance: "12.00oops", displayOrder: 3 }),
  account({ id: "no-class", name: "Unclassified card", type: "credit", isAsset: undefined, balance: "75.25", displayOrder: 4 }),
];

const success = (data: WireAccount[]) => Response.json({ success: true, data });
const signedGet = { method: "GET", path: endpoint, credentials: "include", ...identity };
let client: QueryClient | undefined;
let rootClassName: string;

beforeEach(() => {
  activateOperationLifetime(createOperationLifetime(identity));
  rootClassName = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.unstubAllGlobals();
});

function setup(rows: WireAccount[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const location = memoryLocation({ path: "/", record: true });
  const requests: string[] = [];
  const read = vi.fn(async (_request: Record<string, string | null>) => success(rows));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const path = url.pathname + url.search;
    requests.push(`${method} ${path}`);
    if (method === "GET" && url.pathname === endpoint) {
      const headers = new Headers(init?.headers);
      return read({ method, path, credentials: init?.credentials ?? "", subject: headers.get("x-capital-subject"),
        household: headers.get("x-capital-household") });
    }
    if (method === "GET" && url.pathname === settingsEndpoint) {
      return Response.json({ success: true, data: { settings: {
        userId: identity.subject, theme: "light", currency: "EUR", numberFormat: "EU", timezone: "Africa/Lusaka",
      } } });
    }
    throw new Error(`Unexpected accounts fixture request ${method} ${url.pathname}`);
  });
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <Router hook={location.hook} searchHook={location.searchHook}>
        <SettingsProvider>
          <div className="h-[350px] w-[320px] overflow-hidden"><AccountsWidget /></div>
        </SettingsProvider>
      </Router>
    </QueryClientProvider>,
  );
  return { location, queryClient, read, requests, show, user: userEvent.setup() };
}

const buttonName = (name: string) => `View ${name} account details`;
const row = (name: string) => screen.findByRole("button", { name: buttonName(name) });

async function expectBalance(name: string, amount: string | RegExp, label?: "Owed" | "Credit") {
  const button = await row(name);
  const contents = within(button);
  const value = await contents.findByText(amount);
  const amountText = value.textContent ?? "";
  expect(value).toBeVisible();
  if (label) expect(contents.getByText(label)).toBeVisible();
  else expect(contents.queryByText(/^(?:Owed|Credit)$/)).not.toBeInTheDocument();
  expect(button).toHaveAccessibleDescription(label ? `${amountText} ${label}` : amountText);
  return button;
}

it("uses the recorded asset flag and shows exact signed balances in the row's currency", async () => {
  const { location, queryClient, read, requests, show, user } = setup(balances);
  show();
  const first = await expectBalance("Household card", "-K200,25", "Owed");
  await expectBalance("Overpaid card", /^\+?\$30,75$/, "Credit");
  await expectBalance("Checking overdraft", "-$12,40");
  await expectBalance("Cleared card", "$0,00");
  const fifth = await expectBalance("Truck loan", "-$51,50", "Owed");
  expect(screen.queryByRole("button", { name: buttonName("Sixth account") })).not.toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /^View .* account details$/ })).toHaveLength(5);

  const scrollingRows = screen.getByRole("region", { name: "Account balances" });
  expect(scrollingRows).toHaveClass("min-h-0", "overflow-y-auto");
  expect(scrollingRows).toContainElement(fifth);
  first.focus();
  for (let i = 0; i < 4; i++) await user.tab();
  expect(fifth).toHaveFocus();
  await user.keyboard("{Enter}");
  first.focus();
  await user.keyboard("[Space]");
  const allAccounts = screen.getByRole("link", { name: "View all accounts" });
  expect(allAccounts).toHaveAttribute("href", "/accounts");
  await user.click(allAccounts);
  expect(location.history).toEqual(["/", "/accounts/truck-loan", "/accounts/card", "/accounts"]);

  expect(queryClient.getQueryData(listKey)).toEqual(balances);
  expect(read.mock.calls).toEqual([[signedGet]]);
  expect([...requests].sort()).toEqual([`GET ${endpoint}`, `GET ${settingsEndpoint}`].sort());
});

it("uses property and vehicle estimates and withholds an unproven balance only on its row", async () => {
  const { show } = setup(valuations);
  show();
  const propertyAmount = "$9.999.999.999.999,93";
  const property = await expectBalance(propertyName, propertyAmount);
  const vehicle = await expectBalance("Family vehicle", "K4.510,40");
  expect(within(property).queryByText("$19,00")).not.toBeInTheDocument();
  expect(within(vehicle).queryByText("K32,00")).not.toBeInTheDocument();
  expect(within(property).getByText(propertyName).parentElement).toHaveClass("[overflow-wrap:anywhere]");
  expect(within(property).getByText(propertyAmount).parentElement).toHaveClass("[overflow-wrap:anywhere]");

  for (const name of ["Legacy account", "Invalid balance", "Unclassified card"]) {
    const button = await row(name);
    const contents = within(button);
    expect(contents.getByText("Balance unavailable")).toBeVisible();
    expect(button).toHaveAccessibleDescription("Balance unavailable");
    expect(contents.queryByText(/^[-+]?[$K€]\d/)).not.toBeInTheDocument();
    expect(contents.queryByText(/^(?:Owed|Credit)$/)).not.toBeInTheDocument();
  }
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("withdraws the cached list on refusal and restores only the successful retry", async () => {
  const { queryClient, read, show, user } = setup([balances[0]]);
  show();
  await expectBalance("Household card", "-K200,25", "Owed");
  expect(queryClient.getQueryData(listKey)).toEqual([balances[0]]);

  read.mockResolvedValueOnce(Response.json({ success: false, error: { message: privateDiagnostic } }, { status: 403 }));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: listKey, exact: true }); });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load accounts");
  expect(screen.queryByText(privateDiagnostic)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: buttonName("Household card") })).not.toBeInTheDocument();
  expect(screen.queryByText("No accounts yet. Add your first account!")).not.toBeInTheDocument();

  const reply = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(reply.promise);
  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(read.mock.calls).toEqual([[signedGet], [signedGet], [signedGet]]));
  expect(screen.queryByText("-K200,25")).not.toBeInTheDocument();
  // The stored classification is authoritative even for an unexpected legacy account type.
  const recovered = account({ id: "fresh", name: "Recovered account", type: "credit", isAsset: true, balance: "201.50" });
  await act(async () => reply.resolve(success([recovered])));
  await expectBalance("Recovered account", "$201,50");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(queryClient.getQueryData(listKey)).toEqual([recovered]);
});

it("waits for the first response before showing a genuinely empty list", async () => {
  const { read, show } = setup([]);
  const reply = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(reply.promise);
  const { container } = show();
  expect(container.querySelector(".animate-spin")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("Loading accounts…");
  expect(screen.queryByText("No accounts yet. Add your first account!")).not.toBeInTheDocument();

  await act(async () => reply.resolve(success([])));
  expect(await screen.findByText("No accounts yet. Add your first account!")).toBeVisible();
  expect(screen.getByRole("link", { name: "View all accounts" })).toHaveAttribute("href", "/accounts");
  expect(read.mock.calls).toEqual([[signedGet]]);
});
