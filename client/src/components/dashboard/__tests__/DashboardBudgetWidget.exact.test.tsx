import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsCashflowResponse } from "@shared/reports";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { reportKeys } from "@/hooks/use-reports";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import DashboardBudgetWidget from "../DashboardBudgetWidget";

const month = { from: "2026-07-01", to: "2026-07-31" };
const lastThree = { from: "2026-05-01", to: "2026-07-17" };
const year = { from: "2026-01-01", to: "2026-12-31" };
const timezone = "Africa/Lusaka";
const usd = (amount: string) => ({ amount, currency: "USD" });
const response = (data: unknown) => Response.json({ success: true, data });
const diagnostic = "Private budget diagnostic";

function cashflow(
  range: typeof month, income: string, expenses: string, savings: string, savingsRate: number,
): ReportsCashflowResponse {
  return {
    range: { ...range, interval: "month", baseCurrency: "USD" },
    totals: { income: usd(income), expenses: usd(expenses), savings: usd(savings), savingsRate, debt: usd("0.00") },
    series: [],
  };
}

const monthly = cashflow(month, "5000.00", "3500.00", "1500.00", 30);
const reports = [monthly, cashflow(lastThree, "10000.25", "8100.00", "1900.25", 19),
  cashflow(year, "18000.00", "15000.00", "3000.00", 16.67)];
const reportPath = "/api/reports/cashflow";
const requestUrl = ({ from, to }: typeof month) =>
  `${reportPath}?from=${from}&to=${to}&interval=month&timezone=Africa%2FLusaka`;
const monthlyRead = ["GET", requestUrl(month)];
const monthKey = reportKeys.cashflow({ ...month, interval: "month", timezone });

let client: QueryClient | undefined;
let rootClassName: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-17T12:00:00Z"));
  setHouseholdCalendarTimeZone(timezone);
  rootClassName = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const read = vi.fn(async (_method: string, url: string) => {
    const report = reports.find(({ range }) => requestUrl(range) === url);
    if (!report) throw new Error(`Unexpected cashflow request ${url}`);
    return response(report);
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (url.pathname === reportPath) return read(method, url.pathname + url.search);
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return response({ settings: { userId: "synthetic-budget-viewer", timezone, currency: "ZMW", numberFormat: "EU" } });
    }
    throw new Error(`Unexpected test request ${method} ${url.pathname}`);
  }));
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><DashboardBudgetWidget /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { show, read, queryClient, user: userEvent.setup() };
}

const line = (label: string) => within(screen.getByText(label, { exact: true }).parentElement!);
const retry = () => within(screen.getByRole("alert")).getByRole("button", { name: "Try again" });

it("preserves an exact one-cent USD loss above the safe integer range in cents", async () => {
  const { read, show } = setup();
  read.mockResolvedValueOnce(response(cashflow(month, "90071992547409.93", "90071992547409.94", "-0.01", 0)));
  show();

  expect(await screen.findByText("$90.071.992.547.409,93", { exact: true })).toBeInTheDocument();
  expect(screen.getByText("$90.071.992.547.409,94", { exact: true })).toBeInTheDocument();
  expect(line("Net cashflow").getByText("-$0,01", { exact: true })).toHaveClass("text-rose-600");
  expect(line("Savings rate").getByText("0%", { exact: true })).toBeInTheDocument();
  expect(read.mock.calls).toEqual([monthlyRead]);
});

it.each([
  { basis: "just below a half", income: "1000000000000000.00", expenses: "875000000000000.01",
    savings: "124999999999999.99", serverRate: 12.5, label: "12%" },
  { basis: "a negative half tie", income: "200.00", expenses: "225.00", savings: "-25.00", serverRate: -12.5, label: "-12%" },
])("rounds the whole savings percentage for $basis", async ({ income, expenses, savings, serverRate, label }) => {
  const { read, show } = setup();
  read.mockResolvedValueOnce(response(cashflow(month, income, expenses, savings, serverRate)));
  show();

  await waitFor(() => expect(line("Savings rate").getByText(label, { exact: true })).toBeInTheDocument());
});

it("requests and displays the selected household ranges and leaves the Budget link usable", async () => {
  const { read, show, user } = setup();
  show();
  expect(await screen.findByText("+$1.500,00", { exact: true })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "View Budget" })).toHaveAttribute("href", "/budget");

  await user.click(screen.getByRole("combobox", { name: "Budget period" }));
  await user.click(screen.getByRole("option", { name: "Last 3 months" }));
  expect(await screen.findByText("+$1.900,25", { exact: true })).toBeInTheDocument();
  expect(screen.queryByText("+$1.500,00", { exact: true })).not.toBeInTheDocument();

  await user.click(screen.getByRole("combobox", { name: "Budget period" }));
  await user.click(screen.getByRole("option", { name: "Year" }));
  expect(await screen.findByText("+$3.000,00", { exact: true })).toBeInTheDocument();
  expect(screen.queryByText("+$1.900,25", { exact: true })).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([monthlyRead, ["GET", requestUrl(lastThree)], ["GET", requestUrl(year)]]);
});

it.each([
  { zone: "Pacific/Kiritimati", range: month },
  { zone: "Pacific/Honolulu", range: { from: "2026-06-01", to: "2026-06-30" } },
])("labels the queried household month in $zone", async ({ zone, range }) => {
  // The same instant straddles the month boundary across these two households.
  vi.setSystemTime(new Date("2026-06-30T10:30:00Z"));
  setHouseholdCalendarTimeZone(zone);
  const { read, show } = setup();
  read.mockResolvedValueOnce(response(cashflow(range, "5000.00", "3500.00", "1500.00", 30)));
  show();

  expect(await screen.findByText("+$1.500,00", { exact: true })).toBeInTheDocument();
  const label = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(`${range.from}T00:00:00Z`));
  expect(screen.getByText(label, { exact: true })).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Budget period" })).toHaveTextContent("This month");
  expect(read.mock.calls).toEqual([["GET", requestUrl(range)]]);
});

it.each([
  { invalid: "null report", body: null },
  { invalid: "missing range currency", body: { ...monthly, range: { ...monthly.range, baseCurrency: undefined } } },
  { invalid: "different start date", body: { ...monthly, range: { ...monthly.range, from: "2026-06-01" } } },
  { invalid: "different end date", body: { ...monthly, range: { ...monthly.range, to: "2026-07-17" } } },
  { invalid: "different interval", body: { ...monthly, range: { ...monthly.range, interval: "week" } } },
  { invalid: "missing savings", body: { ...monthly, totals: { ...monthly.totals, savings: undefined } } },
  { invalid: "non-decimal amount", body: { ...monthly, totals: { ...monthly.totals, income: usd("5e3") } } },
  { invalid: "mixed currency", body: { ...monthly, totals: {
    ...monthly.totals, expenses: { amount: "3500.00", currency: "ZMW" },
  } } },
])("withholds a $invalid and recovers with a GET", async ({ body }) => {
  const { read, show, user } = setup();
  read.mockResolvedValueOnce(response(body));
  const { container } = show();

  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load budget summary");
  expect(container).not.toHaveTextContent(/[$K](?:0[.,]00|5[.,]000)|Net cashflow|Savings rate/);
  await user.click(retry());
  expect(await screen.findByText("+$1.500,00", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([monthlyRead, monthlyRead]);
});

it("does not disclose stale values or diagnostics after a failed refresh", async () => {
  const { read, queryClient, show, user } = setup();
  const { container } = show();
  expect(await screen.findByText("+$1.500,00", { exact: true })).toBeInTheDocument();
  read.mockResolvedValueOnce(Response.json({ success: false, error: { message: diagnostic } }, { status: 503 }));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: monthKey, exact: true }); });

  expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't fetch income and expense totals.");
  expect(queryClient.getQueryData(monthKey)).toEqual(monthly);
  expect(container).not.toHaveTextContent(diagnostic);
  expect(container).not.toHaveTextContent(/\$1\.500,00|\$5\.000,00|Net cashflow/);

  read.mockResolvedValueOnce(response(cashflow(month, "5600.00", "3500.00", "2100.00", 37.5)));
  await user.click(retry());
  expect(await screen.findByText("+$2.100,00", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([monthlyRead, monthlyRead, monthlyRead]);
});
