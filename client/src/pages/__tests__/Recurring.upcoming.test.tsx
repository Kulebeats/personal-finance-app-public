import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { recurringKeys, type RecurringTransaction } from "@/hooks/useRecurring";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import Recurring from "@/pages/Recurring";

const householdCurrency = vi.hoisted(() => ({ value: "ZMW" }));

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/transactions/AddTransactionModal", () => ({
  AddTransactionModal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ currency: householdCurrency.value }),
  useFormatters: () => ({ currency: householdCurrency.value }),
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ lifetime: null }) }));

const upcomingPath = "/api/recurring/upcoming?days=30";
const upcomingKey = recurringKeys.upcoming(30);
const managementListPath = "/api/recurring?includePaused=true";
const managementListKey = recurringKeys.list({ includePaused: true });
// Legacy rows can carry null currency in the response even though MoneyDto uses a string.
type RecurringRuleWire = Omit<RecurringTransaction, "amount"> & {
  amount: Omit<RecurringTransaction["amount"], "currency"> & { currency: string | null };
};
let resumeOperation: ReturnType<typeof createOperationLifetime> | undefined;
const listRule: RecurringTransaction = {
  id: "local",
  householdId: "household",
  accountId: "account",
  name: "Local rent",
  amount: { amount: "120.00", currency: "ZMW" },
  type: "expense",
  frequency: "monthly",
  nextDueDate: "2026-02-02",
  isActive: true,
  isPaused: false,
  createdAt: "2026-01-01T12:00:00Z",
  updatedAt: "2026-01-01T12:00:00Z",
};
const pausedBill: RecurringTransaction = {
  ...listRule, id: "paused-bill", name: "Paused gym", isPaused: true,
  amount: { amount: "900.00", currency: "ZMW" }, verifiedCurrency: "ZMW",
};
const pausedLegacy: RecurringRuleWire = {
  ...pausedBill, id: "paused-legacy", name: "Paused legacy bill",
  amount: { amount: "17.25", currency: null }, verifiedCurrency: null,
};
const upcoming: RecurringRuleWire[] = [
  {
    ...listRule,
    id: "usd",
    name: "USD subscription",
    amount: { amount: "41.05", currency: "USD" },
    nextDueDate: "2026-02-01",
  },
  { ...listRule, id: "unknown", name: "Legacy bill", amount: { amount: "17.25", currency: null } },
  listRule,
];

function ok(data: unknown) {
  return Response.json({ success: true, data });
}

function currencyText(amount: number, currency: string) {
  return new Intl.NumberFormat("en-ZM", { style: "currency", currency })
    .format(amount).replace(/\s/g, " ");
}

function mountRecurring(
  readUpcoming: () => Response | Promise<Response>,
  readRules: () => Response | Promise<Response> = () => ok([listRule]),
  resume?: { path: string; respond: (init?: RequestInit) => Response },
) {
  const requests: { path: string; method: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    requests.push({ path, method });
    if (method === "GET") {
      if (path === upcomingPath) return readUpcoming();
      if (path === managementListPath) return readRules();
      if (path.startsWith("/api/recurring/calendar?")) return ok([]);
      if (resume && path === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-csrf" });
    }
    if (resume && path === resume.path && method === "POST") return resume.respond(init);
    throw new Error(`Unexpected recurring test request: ${method} ${path}`);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const user = userEvent.setup();
  const page = () => <QueryClientProvider client={client}><Recurring /></QueryClientProvider>;
  const view = render(page());
  return {
    client, requests, user,
    publishCurrency(currency: string) {
      householdCurrency.value = currency;
      view.rerender(page());
    },
  };
}

function simulateWestOfUtcAtDueDate() {
  // Keep the regression effective even in a UTC test worker.
  const isDueMidnight = (date: Date) => date.getTime() === Date.UTC(2026, 1, 1);
  const getDate = Date.prototype.getDate;
  const toLocaleDateString = Date.prototype.toLocaleDateString;
  vi.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
    return isDueMidnight(this) ? 31 : getDate.call(this);
  });
  vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
    this: Date, locales, options,
  ) {
    return isDueMidnight(this) && options?.month === "short" && !options.timeZone
      ? "Jan"
      : toLocaleDateString.call(this, locales, options);
  });
}

afterEach(() => {
  cleanup();
  if (resumeOperation) retireOperationLifetime(resumeOperation);
  resumeOperation = undefined;
  clearCsrfToken();
  onlineManager.setOnline(true);
  householdCurrency.value = "ZMW";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lists confirmed and unconfirmed paused rules while counting only active rules", async () => {
  const pausedPay: RecurringTransaction = { ...pausedBill, id: "paused-pay", name: "Paused pay", type: "income" };
  const rules: RecurringRuleWire[] = [
    listRule,
    { ...listRule, id: "pay", name: "Active pay", type: "income", amount: { amount: "80.00", currency: "ZMW" } },
    { ...pausedLegacy, id: "active-legacy", name: "Active legacy bill", isPaused: false },
    pausedBill,
    pausedLegacy,
    pausedPay,
  ];
  const { client, requests, user } = mountRecurring(() => ok([listRule]), () => ok(rules));
  const upcomingList = within(await screen.findByTestId("upcoming-bills-list"));
  expect(upcomingList.getByText("Local rent")).toBeVisible();
  expect(upcomingList.getAllByTestId("upcoming-bill-item")).toHaveLength(1);
  expect(screen.getByRole("grid", { name: "Recurring transactions calendar" })).toBeVisible();
  await waitFor(() => expect(requests.some(({ path }) => path.startsWith("/api/recurring/calendar?"))).toBe(true));

  await user.click(screen.getByRole("button", { name: "List view" }));
  const rows = screen.getAllByTestId("recurring-rule-row");
  expect(rows).toHaveLength(6);
  for (const rule of [pausedBill, pausedLegacy, pausedPay]) {
    const pausedRow = screen.getByText(rule.name).closest<HTMLElement>('[data-testid="recurring-rule-row"]')!;
    expect(within(pausedRow).getByText("Paused", { exact: true })).toBeVisible();
  }

  const total = screen.getByRole("heading", { name: "Total Recurring" });
  const summary = within(total.parentElement!);
  expect(summary.getByText(currencyText(200, "ZMW"), { exact: true })).toBeVisible();
  expect(summary.getByText("Bills").parentElement).toHaveTextContent(currencyText(120, "ZMW"));
  expect(summary.getByText("Income").parentElement).toHaveTextContent(currencyText(80, "ZMW"));
  expect(summary.getByText("1 rule is not included because its amount is not confirmed in ZMW.")).toBeVisible();
  expect(screen.getByText("You have 3 recurring transactions set up.")).toBeVisible();
  expect(client.getQueryData(managementListKey)).toEqual(rules);
  expect(requests.filter(({ path }) => path === managementListPath)).toEqual([{ path: managementListPath, method: "GET" }]);
});

it("keeps paused-only rules manageable and resumes a rule through its own action", async () => {
  clearCsrfToken();
  const subject = "synthetic-owner";
  resumeOperation = createOperationLifetime({ subject, household: pausedBill.householdId });
  activateOperationLifetime(resumeOperation);
  const resumed = { ...pausedBill, isPaused: false };
  let currentRule = pausedBill;
  const resumePath = `/api/recurring/${pausedBill.id}/resume`;
  const respond = vi.fn((_init?: RequestInit) => {
    currentRule = resumed;
    return ok(resumed);
  });
  const { client, requests, user } = mountRecurring(() => ok([]), () => ok([currentRule, pausedLegacy]), {
    path: resumePath, respond,
  });
  await user.click(await screen.findByRole("button", { name: "List view" }));
  expect(screen.getAllByTestId("recurring-rule-row")).toHaveLength(2);
  expect(screen.queryByText("No recurring rules")).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "All Scheduled" })).not.toBeInTheDocument();
  const summary = within(screen.getByRole("heading", { name: "Total Recurring" }).parentElement!);
  expect(summary.getAllByText(currencyText(0, "ZMW"), { exact: true })).toHaveLength(3);
  expect(summary.queryByText(/not confirmed in/)).not.toBeInTheDocument();
  expect(await screen.findByText("No upcoming bills")).toBeVisible();
  expect(client.getQueryData(managementListKey)).toEqual([pausedBill, pausedLegacy]);
  const managementReads = () => requests.filter(({ path }) => path === managementListPath);
  const upcomingReads = () => requests.filter(({ path }) => path === upcomingPath);
  expect(managementReads()).toEqual([{ path: managementListPath, method: "GET" }]);
  expect(upcomingReads()).toEqual([{ path: upcomingPath, method: "GET" }]);

  const pausedRow = within(screen.getByText(pausedBill.name).closest<HTMLElement>('[data-testid="recurring-rule-row"]')!);
  await user.click(pausedRow.getByRole("button", { name: "Actions" }));
  await user.click(screen.getByRole("menuitem", { name: "Resume" }));
  expect(await screen.findByText("You have 1 recurring transactions set up.")).toBeVisible();
  expect(pausedRow.queryByText("Paused", { exact: true })).not.toBeInTheDocument();
  expect(client.getQueryData(managementListKey)).toEqual([resumed, pausedLegacy]);
  expect(requests.filter(({ method }) => method === "POST")).toEqual([{ path: resumePath, method: "POST" }]);
  expect(managementReads()).toEqual(Array.from({ length: 2 }, () => ({ path: managementListPath, method: "GET" })));
  expect(upcomingReads()).toEqual(Array.from({ length: 2 }, () => ({ path: upcomingPath, method: "GET" })));
  expect(requests.filter(({ path }) => path === "/api/csrf-token")).toEqual([{ path: "/api/csrf-token", method: "GET" }]);
  expect(respond).toHaveBeenCalledTimes(1);
  const [init] = respond.mock.calls[0];
  expect(init?.credentials).toBe("include");
  const headers = new Headers(init?.headers);
  expect(headers.get("x-csrf-token")).toBe("synthetic-csrf");
  expect(headers.get("x-capital-subject")).toBe(subject);
  expect(headers.get("x-capital-household")).toBe(pausedBill.householdId);
});

it.each([403, 503, 200])("shows native amounts and dates, then recovers from HTTP %i with unusable data", async (status) => {
  simulateWestOfUtcAtDueDate();
  const first = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  const readUpcoming = vi.fn((): Response | Promise<Response> => retry.promise)
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => status === 200 ? ok([null]) : Response.json(
      { success: false, error: { message: "private backend diagnostic" } },
      { status },
    ));
  const { client, requests, user } = mountRecurring(readUpcoming);

  expect(await screen.findByText("Loading upcoming bills…")).toBeVisible();
  expect(screen.queryByText("No upcoming bills")).not.toBeInTheDocument();
  expect(screen.queryByText(/upcoming payments totaling/)).not.toBeInTheDocument();
  expect(screen.getByRole("grid", { name: "Recurring transactions calendar" })).toBeVisible();

  first.resolve(ok(upcoming));
  const sidebar = within(await screen.findByTestId("upcoming-bills-list"));
  const usd = currencyText(41.05, "USD");
  const zmw = currencyText(120, "ZMW");
  const sidebarBill = sidebar.getByText("USD subscription").closest('[data-testid="upcoming-bill-item"]');
  expect(sidebarBill?.querySelector("time")).toHaveTextContent("Feb 1");
  expect(sidebarBill).toHaveTextContent(usd);
  expect(screen.getByText(/upcoming payments totaling/)).toHaveTextContent(`3 upcoming payments totaling ${zmw}`);
  expect(screen.getByText("2 payments are not included because their amounts are not confirmed in ZMW.")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "View All" }));
  const dialog = within(await screen.findByRole("dialog", { name: "All Upcoming Bills" }));
  const dialogBill = dialog.getByText("USD subscription").closest('[data-testid="upcoming-bill-item"]');
  expect(dialogBill).toBeVisible();
  expect(dialogBill).toHaveTextContent(usd);
  expect(dialogBill?.querySelector("time")).toHaveTextContent("Feb 1");
  expect(dialogBill?.querySelector("time")).toHaveAttribute("datetime", "2026-02-01");
  expect(dialog.getByText("17.25", { exact: true })).toBeVisible();
  expect(dialog.queryByText("Jan")).not.toBeInTheDocument();

  await act(async () => { await client.refetchQueries({ queryKey: upcomingKey, exact: true }); });
  expect(await dialog.findByText("Upcoming bills could not be loaded.")).toBeVisible();
  expect(client.getQueryData(upcomingKey)).toEqual(status === 200 ? [null] : upcoming);
  expect(dialog.queryByText("USD subscription")).not.toBeInTheDocument();
  expect(screen.queryByTestId("upcoming-bills-list")).not.toBeInTheDocument();
  expect(dialog.queryByText("No upcoming bills")).not.toBeInTheDocument();
  expect(screen.queryByText(/upcoming payments totaling/)).not.toBeInTheDocument();
  expect(screen.queryByText(/private backend diagnostic/)).not.toBeInTheDocument();
  expect(screen.getByLabelText("Recurring transactions calendar")).toBeInTheDocument();

  const beforeRetry = requests.length;
  await user.click(dialog.getByRole("button", { name: "Retry loading upcoming bills" }));
  expect(await dialog.findByText("Loading upcoming bills…")).toBeVisible();
  expect(dialog.queryByText("USD subscription")).not.toBeInTheDocument();
  expect(dialog.queryByText("No upcoming bills")).not.toBeInTheDocument();
  expect(screen.queryByText(/upcoming payments totaling/)).not.toBeInTheDocument();
  retry.resolve(ok([]));
  expect(await dialog.findByText("No upcoming bills")).toBeVisible();
  expect(requests.slice(beforeRetry)).toEqual([{ path: upcomingPath, method: "GET" }]);
  expect(screen.getByText(/upcoming payments totaling/)).toHaveTextContent("0 upcoming payments totaling");
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "List view" }));
  expect(screen.getByTestId("recurring-rule-row")).toHaveTextContent("Local rent");
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it("keeps confirmed bills and totals through an offline pause and delayed reconnect read", async () => {
  const resumed = Promise.withResolvers<Response>();
  const readUpcoming = vi.fn((): Response | Promise<Response> => resumed.promise)
    .mockImplementationOnce(() => ok(upcoming));
  const { client, requests, user } = mountRecurring(readUpcoming);
  const sidebar = within(await screen.findByTestId("upcoming-bills-list"));
  const usd = currencyText(41.05, "USD");
  const zmw = currencyText(120, "ZMW");
  expect(sidebar.getByText("USD subscription")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "List view" }));
  expect(screen.getByTestId("recurring-rule-row")).toHaveTextContent("Local rent");
  await user.click(screen.getByRole("button", { name: "View All" }));
  const dialog = within(await screen.findByRole("dialog", { name: "All Upcoming Bills" }));

  act(() => onlineManager.setOnline(false));
  await act(async () => {
    void client.invalidateQueries({ queryKey: upcomingKey, exact: true });
  });
  await waitFor(() => expect(client.getQueryState(upcomingKey)?.fetchStatus).toBe("paused"));
  expect(await dialog.findByText("Offline. Showing last saved upcoming bills.")).toBeVisible();
  expect(sidebar.getByText(usd)).toBeInTheDocument();
  expect(dialog.getByText(usd)).toBeVisible();
  expect(dialog.queryByText("No upcoming bills")).not.toBeInTheDocument();
  expect(screen.getByText(/upcoming payments totaling/)).toHaveTextContent(`3 upcoming payments totaling ${zmw}`);
  expect(readUpcoming).toHaveBeenCalledTimes(1);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(readUpcoming).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(dialog.queryByText(/Showing last saved upcoming bills/)).not.toBeInTheDocument());
  expect(dialog.getByText(usd)).toBeVisible();
  expect(sidebar.getByText("USD subscription")).toBeInTheDocument();
  expect(screen.getByText(/upcoming payments totaling/)).toHaveTextContent(`3 upcoming payments totaling ${zmw}`);
  resumed.resolve(ok([listRule]));

  await waitFor(() => expect(dialog.queryByText("USD subscription")).not.toBeInTheDocument());
  expect(dialog.getByText("Local rent")).toBeVisible();
  expect(sidebar.queryByText("USD subscription")).not.toBeInTheDocument();
  expect(screen.getByText(/upcoming payment totaling/)).toHaveTextContent(`1 upcoming payment totaling ${zmw}`);
  await user.keyboard("{Escape}");
  expect(await screen.findByRole("button", { name: "View All" })).toBeEnabled();
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it("keeps confirmed upcoming data during a normal online refresh and replaces it on success", async () => {
  const refresh = Promise.withResolvers<Response>();
  const readUpcoming = vi.fn((): Response | Promise<Response> => refresh.promise)
    .mockImplementationOnce(() => ok(upcoming));
  const { client, requests, user, publishCurrency } = mountRecurring(readUpcoming);
  const sidebar = within(await screen.findByTestId("upcoming-bills-list"));
  await user.click(screen.getByRole("button", { name: "View All" }));
  const dialog = within(await screen.findByRole("dialog", { name: "All Upcoming Bills" }));
  const usd = currencyText(41.05, "USD");

  act(() => { void client.refetchQueries({ queryKey: upcomingKey, exact: true }); });
  await waitFor(() => expect(readUpcoming).toHaveBeenCalledTimes(2));
  expect(client.getQueryState(upcomingKey)?.fetchStatus).toBe("fetching");
  // Render against the pending read even if the query observer has not notified React yet.
  publishCurrency("ZMW");
  expect(sidebar.getByText(usd)).toBeInTheDocument();
  expect(dialog.getByText(usd)).toBeVisible();
  expect(screen.getByText(/upcoming payments totaling/)).toHaveTextContent(
    `3 upcoming payments totaling ${currencyText(120, "ZMW")}`,
  );
  expect(dialog.queryByText(/Offline|Loading upcoming bills/)).not.toBeInTheDocument();
  refresh.resolve(ok([{ ...listRule, name: "Updated rent", amount: { amount: "130.00", currency: "ZMW" } }]));

  expect(await dialog.findByText("Updated rent")).toBeVisible();
  expect(sidebar.getByText("Updated rent")).toBeInTheDocument();
  expect(dialog.queryByText(usd)).not.toBeInTheDocument();
  expect(screen.getByText(/upcoming payment totaling/)).toHaveTextContent(
    `1 upcoming payment totaling ${currencyText(130, "ZMW")}`,
  );
  publishCurrency("");
  expect(screen.getByText(/upcoming payment\./)).toHaveTextContent("1 upcoming payment.");
  expect(dialog.getByText(currencyText(130, "ZMW"))).toBeVisible();
  await user.keyboard("{Escape}");
  await screen.findByRole("button", { name: "View All" });
  expect(screen.getByRole("button", { name: "View All" })).toBeEnabled();
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it("waits for the first rules read and labels its total separately from the calendar month", async () => {
  onlineManager.setOnline(false);
  const rules = Promise.withResolvers<Response>();
  const { client, requests, user } = mountRecurring(() => ok(upcoming), () => rules.promise);

  expect(await screen.findByRole("status")).toHaveTextContent("Connect to the internet to load recurring transactions.");
  await waitFor(() => expect(client.getQueryState(managementListKey)?.fetchStatus).toBe("paused"));
  expect(screen.queryByRole("grid")).not.toBeInTheDocument();
  expect(screen.queryByText("Total Recurring")).not.toBeInTheDocument();
  expect(screen.queryByText("No recurring rules")).not.toBeInTheDocument();
  expect(requests).toEqual([]);

  act(() => onlineManager.setOnline(true));
  expect(await screen.findByText("Loading recurring transactions...")).toBeVisible();
  expect(screen.queryByText("Total Recurring")).not.toBeInTheDocument();
  expect(requests.some(({ path }) => path.startsWith("/api/recurring/calendar?"))).toBe(false);
  rules.resolve(ok([listRule]));

  const total = await screen.findByRole("heading", { name: "Total Recurring" });
  const totalCard = total.parentElement;
  const calendar = screen.getByRole("grid", { name: "Recurring transactions calendar" });
  const month = screen.getByRole("heading", { level: 2 }).textContent;
  expect(calendar).toBeVisible();
  expect(totalCard).toHaveTextContent("One amount per rule, regardless of payment frequency.");
  expect(totalCard).toHaveTextContent(currencyText(120, "ZMW"));
  expect(totalCard).not.toHaveTextContent(/calendar month|estimated for/i);
  expect(screen.getByText(`Selected calendar month ${month}`)).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Next month" }));
  const nextMonth = screen.getByRole("heading", { level: 2 }).textContent;
  expect(nextMonth).not.toBe(month);
  expect(screen.getByText(`Selected calendar month ${nextMonth}`)).toBeVisible();
  expect(totalCard).toHaveTextContent(currencyText(120, "ZMW"));
  await user.click(screen.getByRole("button", { name: "List view" }));
  expect(screen.getByTestId("recurring-rule-row")).toHaveTextContent("Local rent");
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it.each(["", "invalid"])("keeps loaded bills usable before household currency %j is replaced", async (currency) => {
  householdCurrency.value = currency;
  const { client, requests, user, publishCurrency } = mountRecurring(() => ok(upcoming));
  const sidebar = within(await screen.findByTestId("upcoming-bills-list"));
  const usd = currencyText(41.05, "USD");
  const zmw = currencyText(120, "ZMW");
  const totalCard = screen.getByRole("heading", { name: "Total Recurring" }).parentElement;
  const cachedRules = client.getQueryData(managementListKey);
  const cachedUpcoming = client.getQueryData(upcomingKey);
  expect(cachedRules).toEqual([listRule]);
  expect(cachedUpcoming).toEqual(upcoming);
  expect(totalCard).toHaveTextContent("Totals are unavailable until the household currency is available.");
  expect(totalCard).not.toHaveTextContent("0.00");
  expect(screen.getByText(/upcoming payments/)).toHaveTextContent("3 upcoming payments.");
  expect(screen.getByText("Upcoming total unavailable until the household currency is available.")).toBeVisible();
  expect(screen.queryByText(/not confirmed in/)).not.toBeInTheDocument();
  expect(sidebar.getByText(usd)).toBeVisible();
  expect(sidebar.getByText("17.25")).toBeVisible();
  expect(sidebar.getByText(zmw)).toBeVisible();

  await user.click(screen.getByRole("button", { name: "View All" }));
  const dialog = within(await screen.findByRole("dialog", { name: "All Upcoming Bills" }));
  expect(dialog.getByText(usd)).toBeVisible();
  const recurringReads = requests.filter(({ path }) => path === managementListPath || path === upcomingPath);
  expect(recurringReads).toHaveLength(2);

  publishCurrency("ZMW");
  expect(dialog.getByText(usd)).toBeVisible();
  expect(screen.getByText(/upcoming payments totaling/)).toHaveTextContent(`3 upcoming payments totaling ${zmw}`);
  expect(screen.getByText("2 payments are not included because their amounts are not confirmed in ZMW.")).toBeInTheDocument();
  expect(totalCard).toHaveTextContent(zmw);
  expect(totalCard).toHaveTextContent("One amount per rule, regardless of payment frequency.");
  expect(screen.queryByText(/unavailable until the household currency/)).not.toBeInTheDocument();
  expect(client.getQueryData(managementListKey)).toBe(cachedRules);
  expect(client.getQueryData(upcomingKey)).toBe(cachedUpcoming);
  expect(requests.filter(({ path }) => path === managementListPath || path === upcomingPath)).toEqual(recurringReads);
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});
