import type { ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { reportKeys } from "@/hooks/use-reports";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import type { ReportsCashflowResponse } from "@shared/reports";
import CashFlowWidget from "../CashFlowWidget";

type ChartRow = { name: string; income: number; expenses: number };
type ChartEntry = { value: number; name: string; dataKey: string; payload: ChartRow };
const chart = vi.hoisted(() => ({ rows: [] as ChartRow[] }));
vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
  BarChart: ({ data, children }: { data: ChartRow[]; children: ReactNode }) => {
    chart.rows = data;
    return <div data-testid="cashflow-chart">{children}</div>;
  },
  Bar: () => null,
  XAxis: () => null,
  Tooltip: ({ formatter }: {
    formatter: (value: number, name: string, item: ChartEntry, index: number, entries: ChartEntry[]) => [string, string];
  }) => {
    const row = chart.rows[0];
    const entries = (["income", "expenses"] as const).map(key => ({
      value: row[key], name: key, dataKey: key, payload: row,
    }));
    return <div data-testid="historical-tooltip">{entries.map((item, index) => {
      const [value, label] = formatter(item.value, item.name, item, index, entries);
      return <div key={item.dataKey}><span>{label}</span> <span>{value}</span></div>;
    })}</div>;
  },
}));

const path = "/api/reports/cashflow";
const params = { from: "2026-06-01", to: "2026-11-01", interval: "month", timezone: "Africa/Lusaka" } as const;
const money = (amount: string) => ({ amount, currency: "USD" });
type Month = ReportsCashflowResponse["series"][number];

function month(date: string, income = "0.00", expenses = "0.00"): Month {
  return {
    periodStart: date,
    periodEnd: date,
    label: new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }),
    income: money(income), expenses: money(expenses), savings: money(new Decimal(income).minus(expenses).toFixed(2)),
    savingsRate: 0, debt: money("0.00"),
  };
}

const months = [
  month("2026-06-01", "90071992547408.91", "-90071992547407.95"),
  month("2026-07-01"), month("2026-08-01"), month("2026-09-01"), month("2026-10-01"),
  month("2026-11-01", "90071992547409.93", "90071992547409.95"),
];

function report(series = months): ReportsCashflowResponse {
  const sum = (field: "income" | "expenses" | "savings") => money(
    series.reduce((total, row) => total.plus(row[field].amount), new Decimal(0)).toFixed(2),
  );
  const elapsedTotals = { income: sum("income"), expenses: sum("expenses"), savings: sum("savings") };
  return {
    range: { from: params.from, to: params.to, interval: "month", baseCurrency: "USD", elapsedPeriods: series.length },
    series,
    totals: { ...elapsedTotals, debt: money("0.00"), savingsRate: 0 },
    elapsedTotals,
  };
}

const envelope = (data: unknown) => Response.json({ success: true, data });
const diagnostic = "Private synthetic ledger diagnostic";
const refusal = () => Response.json({ success: false, error: { message: diagnostic } }, { status: 503 });

let client: QueryClient | undefined;
let rootClassName: string;
let previousOnline: boolean;

function setup(data: unknown = report()) {
  rootClassName = document.documentElement.className;
  vi.useFakeTimers({ toFake: ["Date"] });
  // It is already November 1 in Lusaka, although UTC is still October 31.
  vi.setSystemTime(new Date("2026-10-31T22:30:00Z"));
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  const read = vi.fn(async (_url: URL) => envelope(data));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === path) return read(url);
    if (url.pathname === "/api/settings/display") return envelope({ settings: {
      userId: "synthetic-viewer", currency: "ZMW", numberFormat: "EU", timezone: "Africa/Lusaka", theme: "light",
    } });
    throw new Error(`Unexpected read of ${url.pathname}`);
  }));
  const show = () => render(<QueryClientProvider client={queryClient}>
    <SettingsProvider><CashFlowWidget /></SettingsProvider>
  </QueryClientProvider>);
  return { queryClient, read, show, user: userEvent.setup() };
}

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
});

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(previousOnline);
  chart.rows = [];
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const currentIncome = "$90.071.992.547.409,93";
const currentExpenses = "$90.071.992.547.409,95";

it("shows a waiting state during a cold offline read and loads the chart on reconnect", async () => {
  const { queryClient, read, show } = setup();
  const reconnect = Promise.withResolvers<Response>();
  const key = reportKeys.cashflow(params);
  read.mockReturnValueOnce(reconnect.promise);
  onlineManager.setOnline(false);
  show();

  await waitFor(() => expect(queryClient.getQueryState(key)).toMatchObject({ status: "pending", fetchStatus: "paused" }));
  const expectWaiting = () => {
    expect(screen.getByRole("status", { name: "Loading cash flow data" })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByText("No data available")).not.toBeInTheDocument();
    expect(screen.queryByTestId("cashflow-chart")).not.toBeInTheDocument();
  };
  expectWaiting();
  expect(read).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(queryClient.getQueryState(key)?.fetchStatus).toBe("fetching");
  expectWaiting();

  await act(async () => reconnect.resolve(envelope(report())));
  expect(await screen.findByText(currentIncome, { exact: true })).toBeVisible();
  expect(screen.getByTestId("cashflow-chart")).toBeVisible();
  expect(screen.queryByRole("status", { name: "Loading cash flow data" })).not.toBeInTheDocument();
  expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([params]);
});

it("uses exact USD strings for the current header and a different historical tooltip", async () => {
  const { read, show } = setup();
  show();

  expect(await screen.findByText(currentIncome, { exact: true })).toBeVisible();
  expect(screen.getByText(currentExpenses, { exact: true })).toBeVisible();
  const historical = within(screen.getByTestId("historical-tooltip"));
  expect(historical.getByText("Income", { exact: true })).toBeVisible();
  expect(historical.getByText("$90.071.992.547.408,91", { exact: true })).toBeVisible();
  expect(historical.getByText("Expenses", { exact: true })).toBeVisible();
  expect(historical.getByText("$90.071.992.547.407,95", { exact: true })).toBeVisible();
  expect(historical.queryByText(currentIncome)).not.toBeInTheDocument();
  expect(chart.rows.map(row => row.name)).toEqual(["Jun", "Jul", "Aug", "Sep", "Oct", "Nov"]);
  expect(chart.rows[0].income).toEqual(expect.any(Number));
  expect(chart.rows[0].expenses).toBeGreaterThan(0);
  expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([params]);
});

it("distinguishes a valid empty report from a valid month with zero amounts", async () => {
  const { read, show } = setup(report([]));
  const page = show();
  expect(await screen.findByText("No data available", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByTestId("cashflow-chart")).not.toBeInTheDocument();
  page.unmount();
  client?.clear();

  read.mockResolvedValueOnce(envelope(report([month("2026-11-01")])));
  show();
  expect(await screen.findByTestId("cashflow-chart")).toBeVisible();
  expect(await screen.findAllByText("$0,00", { exact: true })).toHaveLength(4);
  expect(screen.queryByText("No data available")).not.toBeInTheDocument();
});

it.each([
  { problem: "missing reporting currency", mutate: (read: ReportsCashflowResponse) => ({ ...read,
    range: { ...read.range, baseCurrency: undefined } }) },
  { problem: "mixed historical currency", mutate: (read: ReportsCashflowResponse) => ({ ...read,
    series: [{ ...read.series[0], income: { amount: "1.23", currency: "ZMW" } }, ...read.series.slice(1)] }) },
  { problem: "malformed expense value", mutate: (read: ReportsCashflowResponse) => ({ ...read,
    series: [...read.series.slice(0, -1), { ...read.series[5], expenses: money("12invalid") }] }) },
  { problem: "invalid calendar bucket", mutate: (read: ReportsCashflowResponse) => ({ ...read,
    series: [{ ...read.series[0], periodStart: "2026-06-31" }, ...read.series.slice(1)] }) },
  { problem: "an end date in the next month for a historical bucket", mutate: (read: ReportsCashflowResponse) => ({ ...read,
    series: [{ ...read.series[0], periodEnd: "2026-07-01" }, ...read.series.slice(1)] }) },
  { problem: "an end date beyond the range for the final bucket", mutate: (read: ReportsCashflowResponse) => ({ ...read,
    series: [...read.series.slice(0, -1), { ...read.series[5], periodEnd: "2026-11-02" }] }) },
  { problem: "a missing final month", mutate: (read: ReportsCashflowResponse) =>
    report([...read.series.slice(0, -2), month("2026-10-01", "48.20", "7.19")]) },
  { problem: "non-array series", mutate: (read: ReportsCashflowResponse) => ({ ...read, series: null }) },
])("withholds a successful HTTP response with $problem until a valid Retry", async ({ mutate }) => {
  const { read, show, user } = setup();
  read.mockResolvedValueOnce(envelope(mutate(report())));
  show();

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/fail|unavailable|couldn.t load/i);
  expect(screen.queryByTestId("cashflow-chart")).not.toBeInTheDocument();
  expect(screen.queryByText(currentIncome)).not.toBeInTheDocument();
  expect(screen.queryByText("$0,00")).not.toBeInTheDocument();
  expect(screen.queryByText("No data available")).not.toBeInTheDocument();
  await user.click(within(alert).getByRole("button", { name: /retry|try again/i }));

  expect(await screen.findByText(currentIncome, { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([params, params]);
});

it("withdraws warm amounts after a failed refresh and retries the same GET without showing diagnostics", async () => {
  const { queryClient, read, show, user } = setup();
  const { container } = show();
  expect(await screen.findByText(currentIncome, { exact: true })).toBeVisible();

  read.mockResolvedValueOnce(refusal());
  const key = reportKeys.cashflow(params);
  await act(async () => { await queryClient.invalidateQueries({ queryKey: key, exact: true }); });
  const alert = await screen.findByRole("alert");
  expect(queryClient.getQueryData(key)).toEqual(report());
  expect(container).not.toHaveTextContent(diagnostic);
  expect(screen.queryByText(currentIncome)).not.toBeInTheDocument();
  expect(screen.queryByTestId("cashflow-chart")).not.toBeInTheDocument();

  await user.click(within(alert).getByRole("button", { name: /retry|try again/i }));
  expect(await screen.findByText(currentIncome, { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(read.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([params, params, params]);
});
