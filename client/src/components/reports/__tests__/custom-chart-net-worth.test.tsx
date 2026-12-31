/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { AnnualNetWorth, CustomChartConfig, ReportsCustomResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { protectedFetch } from "@/lib/protected-fetch";
import CustomChartWidget from "../CustomChartWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({ useHousehold: () => ({ data: { household: { currency: "ZMW" } } }) }));
vi.mock("../CustomChartWidget/components/CustomBarChart", () => ({
  CustomBarChart: ({ chartData }: { chartData: ReportsCustomResponse["data"] }) => (
    <div data-testid="net-worth-points">{JSON.stringify(chartData)}</div>
  ),
}));

type NetWorthReport = ReportsCustomResponse & { netWorth?: AnnualNetWorth };

const config = {
  id: "year-worth",
  name: "Household balance history",
  chartType: "bar",
  primaryMetric: "netWorth",
  period: "monthly",
  order: 0,
  showAverage: true,
} satisfies CustomChartConfig;
const params = {
  chartType: config.chartType, primaryMetric: config.primaryMetric, period: config.period,
  from: "2025-01-01", to: "2025-12-31",
};
const key = reportKeys.custom(params);
const fetchReport = vi.mocked(protectedFetch);
const chartPoints = "net-worth-points";
const recordedDate = "2025-10-30";
const recordedDay = /(?:2025-10-30|30\s+Oct(?:ober)?\s+2025|Oct(?:ober)?\s+30,?\s+2025)/i;
const liveDay = /(?:2025-12-15|15\s+Dec(?:ember)?\s+2025|Dec(?:ember)?\s+15,?\s+2025)/i;
const totals = { primary: 7654.32, average: -512.34 };
const rows = [{ label: "Sep 2025", primary: -900.30 }, { label: "Oct 2025", primary: -248.75 }];

function recorded(amount: string, asOf = recordedDate, currency = "ZMW"): AnnualNetWorth {
  return { status: "recorded", asOf, value: { amount, currency }, change: null };
}

function success(netWorth: AnnualNetWorth | undefined, data = rows, figures = totals) {
  const report: NetWorthReport = { config, data, totals: figures, ...(netWorth ? { netWorth } : {}) };
  return Response.json({ success: true, data: report });
}

let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  fetchReport.mockImplementation(async input => { throw new Error(`Unexpected net worth chart read: ${input}`); });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
  onlineManager.setOnline(wasOnline);
  vi.useRealTimers();
});

function mount() {
  const { hook, searchHook } = memoryLocation({ path: "/reports?year=2025" });
  render(
    <QueryClientProvider client={client}>
      <Router hook={hook} searchHook={searchHook}><CustomChartWidget config={config} /></Router>
    </QueryClientProvider>,
  );
  return screen.getByRole("region", { name: config.name });
}

function expectReads(count: number) {
  expect(fetchReport).toHaveBeenCalledTimes(count);
  for (const [input, init] of fetchReport.mock.calls) {
    const url = new URL(String(input), "https://example.test");
    expect(url.pathname).toBe("/api/reports/custom");
    expect(Object.fromEntries(url.searchParams)).toEqual(params);
    expect(init?.method ?? "GET").toBe("GET");
  }
}

function expectNoPlot(chart: HTMLElement) {
  expect(within(chart).queryByTestId(chartPoints)).not.toBeInTheDocument();
  expect(chart).not.toHaveTextContent(/\baverage\b/i);
}

function expectNoValue(chart: HTMLElement) {
  expectNoPlot(chart);
  expect(chart).not.toHaveTextContent(/\b\d[\d,]*\.\d{2}\b/);
}

it.each([
  { state: "signed", amount: "-248.75", plotted: -248.75, shown: /-K\s*248\.75\b/ },
  { state: "zero", amount: "0.00", plotted: 0, shown: /\bK\s*0\.00\b/ },
])("shows and plots the $state recorded balance with its as-of date", async ({ amount, plotted, shown }) => {
  const data = [rows[0], { ...rows[1], primary: plotted }];
  fetchReport.mockResolvedValueOnce(success(recorded(amount), data));
  const chart = mount();
  const report = within(chart);

  expect(await report.findByText(shown)).toBeVisible();
  expect(report.getByText(recordedDay)).toBeVisible();
  expect(await report.findByTestId(chartPoints)).toHaveTextContent(JSON.stringify(data));
  expect(chart).toHaveTextContent(/Average\s*:?\s*-K\s*512\.34\b/i);
  expect(chart).not.toHaveTextContent(/7,?654\.32/);
  expectReads(1);
});

it("shows exact in-year live money and its date without turning it into chart history", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2025-12-15T10:00:00Z") });
  fetchReport.mockResolvedValueOnce(success({
    status: "live", asOf: "2025-12-15", value: { amount: "90071992547409.93", currency: "ZMW" }, change: null,
  }, []));
  const chart = mount();
  const report = within(chart);

  expect(await report.findByText(/\bK\s*90,071,992,547,409\.93\b/)).toBeVisible();
  expect(report.getByText(liveDay)).toBeVisible();
  expect(report.getByText(/^live as of\b/i)).toBeVisible();
  expectNoPlot(chart);
  expect(chart).not.toHaveTextContent(/7,?654\.32/);
  expectReads(1);
});

it("shows no net worth history without a zero balance for an unrecorded year", async () => {
  fetchReport.mockResolvedValueOnce(success({ status: "not_recorded", asOf: null, value: null, change: null }, [], {
    primary: 0, average: 0,
  }));
  const chart = mount();

  expect(await within(chart).findByText(/No net worth history/i)).toBeVisible();
  expectNoValue(chart);
  expectReads(1);
});

it.each([
  { state: "incomplete valuation", netWorth: { status: "incomplete", asOf: null, value: null, change: null } },
  { state: "out-of-year date", netWorth: recorded("-248.75", "2024-12-31") },
  { state: "invalid calendar date", netWorth: recorded("-248.75", "2025-02-29") },
  { state: "different currency", netWorth: recorded("-248.75", recordedDate, "USD") },
  { state: "missing legacy metadata", netWorth: undefined },
] satisfies { state: string; netWorth: AnnualNetWorth | undefined }[])(
  "withholds populated rows and totals when there is $state", async ({ netWorth }) => {
    fetchReport.mockResolvedValueOnce(success(netWorth));
    const chart = mount();

    expect(await within(chart).findByText(/Net worth unavailable/i)).toBeVisible();
    expectNoValue(chart);
    expectReads(1);
  },
);

it("withdraws recorded money during an offline refresh and after a refused read", async () => {
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(recorded("-248.75"))).mockReturnValueOnce(pending.promise);
  const chart = mount();
  const report = within(chart);
  expect(await report.findByText(/-K\s*248\.75\b/)).toBeVisible();
  expect(await report.findByTestId(chartPoints)).toBeInTheDocument();

  act(() => {
    onlineManager.setOnline(false);
    void client.invalidateQueries({ queryKey: key, exact: true });
  });
  expect(await report.findByRole("status")).toHaveTextContent(/Waiting for a connection/i);
  expectNoValue(chart);
  expectReads(1);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectReads(2));
  expectNoValue(chart);
  await act(async () => pending.resolve(Response.json({
    success: false, error: { code: "FORBIDDEN", message: "Internal report refusal" },
  }, { status: 403 })));

  const alert = await report.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load custom chart");
  expect(within(alert).getByRole("button", { name: "Try again" })).toBeVisible();
  expectNoValue(chart);
  expectReads(2);
});
