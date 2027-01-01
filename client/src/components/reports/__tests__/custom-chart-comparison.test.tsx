/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { AnnualNetWorth, CustomChartConfig, ReportsCustomResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { calendarToday, setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { protectedFetch } from "@/lib/protected-fetch";
import { CustomChartBuilderModal } from "../CustomChartBuilderModal";
import CustomChartWidget from "../CustomChartWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({ useHousehold: () => ({ data: { household: { currency: "ZMW" } } }) }));
vi.mock("../CustomChartWidget/components/CustomBarChart", () => ({
  CustomBarChart: ({ chartData }: { chartData: ReportsCustomResponse["data"] }) => (
    <div data-testid="comparison-plot">{JSON.stringify(chartData)}</div>
  ),
}));

const config = {
  id: "expenses", name: "Spending history", chartType: "bar", primaryMetric: "expenses",
  secondaryMetric: "income", period: "monthly", order: 0, showAverage: true,
} satisfies CustomChartConfig;
const baseParams = {
  chartType: "bar", primaryMetric: "expenses", secondaryMetric: "income", period: "monthly",
  from: "2024-01-01", to: "2024-12-31",
};
const { period: _period, secondaryMetric: _secondary, ...groupParams } = baseParams;
const fetchReport = vi.mocked(protectedFetch);
const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const rows = [{ label: "Jan", primary: 12.50, secondary: 211 }, { label: "Feb", primary: 30.25, secondary: 322 }];
const pair = {
  metric: "expenses",
  currency: "ZMW",
  current: { from: "2024-01-01", to: "2024-02-29", value: money("42.75") },
  previous: { from: "2023-01-01", to: "2023-02-28", value: money("-25.40") },
};
const comparisonTitle = "Comparison (expenses)";
const plot = "comparison-plot";
const leapDayKey = reportKeys.custom({ ...baseParams, showComparison: true, comparisonDay: "2024-02-29" });
let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2024-02-29T10:00:00Z") });
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchReport.mockImplementation(async input => { throw new Error(`Unexpected custom chart request: ${input}`); });
});

afterEach(() => {
  cleanup();
  client.clear();
  fetchReport.mockReset();
  onlineManager.setOnline(wasOnline);
  vi.useRealTimers();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
});

function success(comparison: unknown = pair, data: ReportsCustomResponse["data"] = rows, netWorth?: AnnualNetWorth,
  totals: ReportsCustomResponse["totals"] = { primary: 42.75, average: 21.38 }, exact?: unknown) {
  return Response.json({ success: true, data: { config, data, totals, comparison, netWorth, money: exact } });
}

function mount(children: ReactNode = <CustomChartWidget config={{ ...config, showComparison: true }} />) {
  const { hook, searchHook } = memoryLocation({ path: "/reports?year=2024" });
  render(<QueryClientProvider client={client}>
    <Router hook={hook} searchHook={searchHook}>{children}</Router>
  </QueryClientProvider>);
  return screen.getByRole("region", { name: config.name });
}

function expectReads(flags: boolean[], params: Record<string, string> = baseParams) {
  expect(fetchReport).toHaveBeenCalledTimes(flags.length);
  for (const [index, [input, init]] of fetchReport.mock.calls.entries()) {
    const url = new URL(String(input), "https://example.test");
    expect(url.pathname).toBe("/api/reports/custom");
    expect(init?.method ?? "GET").toBe("GET");
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...params, ...(flags[index] ? { showComparison: "true" } : {}) });
  }
}

function expectPeriod(comparison: HTMLElement, label: string, amount: RegExp, dates: string[]) {
  const period = within(comparison).getByText(label, { exact: true }).parentElement!;
  expect(within(period).getByText(amount)).toBeVisible();
  expect(Array.from(period.querySelectorAll("time"), time => time.dateTime)).toEqual(dates);
}

function expectHidden(chart: HTMLElement) {
  expect(within(chart).queryByRole("region", { name: /comparison/i })).not.toBeInTheDocument();
  expect(chart).not.toHaveTextContent(/K\s*42\.75|25\.40|Comparison unavailable/i);
}

it("shows the primary comparison and leap-day pair alongside the chart and average", async () => {
  fetchReport.mockResolvedValueOnce(success());
  const chart = mount();
  const section = await within(chart).findByRole("region", { name: comparisonTitle });

  expectPeriod(section, "Current", /K\s*42\.75/, ["2024-01-01", "2024-02-29"]);
  expectPeriod(section, "Last year", /-K\s*25\.40/, ["2023-01-01", "2023-02-28"]);
  expect(section).not.toHaveTextContent(/once per tag/);
  expect(chart).toHaveTextContent(/Average \(expenses\)\s*K\s*21\.38/);
  expect(within(chart).getByTestId(plot)).toHaveTextContent(JSON.stringify(rows));
  expectReads([true]);
});

it("keeps a finished year's full-year comparison exact beyond safe numeric cents", async () => {
  vi.setSystemTime(new Date("2025-04-01T08:00:00Z"));
  const value = money("90071992547409.93");
  const projected = Number(value.amount);
  const data = [{ label: "Jan", primary: projected, secondary: 211 }];
  fetchReport.mockResolvedValueOnce(success({
    ...pair, current: { ...pair.current, to: "2024-12-31", value }, previous: { ...pair.previous, to: "2023-12-31" },
  }, data, undefined, { primary: projected, average: projected }));
  const chart = mount(<CustomChartWidget config={{ ...config, showAverage: false, showComparison: true }} />);
  const section = await within(chart).findByRole("region", { name: comparisonTitle });

  expectPeriod(section, "Current", /K\s*90,071,992,547,409\.93/, ["2024-01-01", "2024-12-31"]);
  expectPeriod(section, "Last year", /-K\s*25\.40/, ["2023-01-01", "2023-12-31"]);
  expect(within(chart).getByTestId(plot)).toHaveTextContent(JSON.stringify(data));
  expectReads([true]);
  expect(client.getQueryCache().getAll().map(query => query.queryKey)).toEqual([
    reportKeys.custom({ ...baseParams, showComparison: true }),
  ]);
});

it.each(["90071992547409.93", "90071992547409.94"])(
  "validates the comparison's current cent value against the exact report total (%s)", async amount => {
    const exact = money("90071992547409.93");
    const projected = Number(exact.amount);
    expect(Number(amount)).toBe(projected);
    fetchReport.mockResolvedValueOnce(success({ ...pair, current: { ...pair.current, value: money(amount) } },
      [{ label: "Jan", primary: projected, secondary: 211 }], undefined, { primary: projected },
      { points: [{ label: "Jan", primary: exact, secondary: money("211.00") }],
        totals: { primary: exact, secondary: money("211.00") } }));
    const chart = mount(<CustomChartWidget config={{ ...config, showComparison: true, showAverage: false }} />);

    if (amount === exact.amount) {
      const section = await within(chart).findByRole("region", { name: comparisonTitle });
      expectPeriod(section, "Current", /K\s*90,071,992,547,409\.93/, ["2024-01-01", "2024-02-29"]);
    } else {
      expect(await within(chart).findByText("Comparison unavailable")).toBeVisible();
      expect(within(chart).queryByRole("region", { name: comparisonTitle })).not.toBeInTheDocument();
    }
    expectReads([true]);
  },
);

it.each([false, undefined])("keeps the existing read and cache key when the setting is %s", async showComparison => {
  fetchReport.mockResolvedValueOnce(success());
  const saved = showComparison === false ? { ...config, showComparison } : config;
  const chart = mount(<CustomChartWidget config={saved} />);
  await within(chart).findByTestId(plot);

  expectHidden(chart);
  expectReads([false]);
  expect(client.getQueryCache().getAll().map(query => query.queryKey)).toEqual([reportKeys.custom(baseParams)]);
  expect(reportKeys.custom({ ...baseParams, showComparison: false })).toEqual(reportKeys.custom(baseParams));
});

it("changes only the builder preview read and withholds comparison while its new key is pending or off", async () => {
  const enabled = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success()).mockReturnValueOnce(enabled.promise).mockResolvedValueOnce(success());
  const save = vi.fn();
  const chart = mount(<CustomChartBuilderModal open initialConfig={config} onOpenChange={vi.fn()} onSave={save} />);
  const toggle = screen.getByRole("checkbox", { name: /vs last year/i });
  const user = userEvent.setup();
  await within(chart).findByTestId(plot);
  expect(screen.getByText("Preview for the selected year")).toBeVisible();
  expectHidden(chart);
  expectReads([false]);

  await user.click(toggle);
  await waitFor(() => expectReads([false, true]));
  expectHidden(chart);
  await act(async () => enabled.resolve(success()));
  expect(await within(chart).findByRole("region", { name: comparisonTitle })).toBeVisible();
  expect(client.getQueryData(leapDayKey)).toMatchObject({ comparison: pair });

  await user.click(toggle);
  await waitFor(() => expectReads([false, true, false]));
  await within(chart).findByTestId(plot);
  expectHidden(chart);
  expect(save).not.toHaveBeenCalled();
});

it.each([
  { basis: "legacy", reply: null, legacy: true },
  { basis: "missing", reply: null },
  { basis: "wrong metric", reply: { ...pair, metric: "income" } },
  { basis: "wrong report currency", reply: { ...pair, currency: "USD" } },
  { basis: "wrong amount currency", reply: { ...pair, previous: { ...pair.previous, value: money("25.40", "USD") } } },
  { basis: "malformed money", reply: { ...pair, current: { ...pair.current, value: money("25.400") } } },
  { basis: "wrong selected year", reply: { ...pair, current: { ...pair.current, from: "2025-01-01" } } },
  { basis: "unpaired periods", reply: { ...pair, previous: { ...pair.previous, to: "2023-02-27" } } },
  { basis: "invalid calendar day", reply: { ...pair, previous: { ...pair.previous, to: "2023-02-29" } } },
  { basis: "future cutoff", reply: { ...pair, current: { ...pair.current, to: "2024-03-01" },
    previous: { ...pair.previous, to: "2023-03-01" } } },
  { basis: "inconsistent current total", reply: pair, totals: { primary: 42.74 } },
])("shows comparison unavailable for a $basis basis while preserving the plot", async ({ reply, legacy, totals }) => {
  fetchReport.mockResolvedValueOnce(legacy
    ? Response.json({ success: true, data: { config, data: rows, totals: { primary: 42.75 } } })
    : success(reply, rows, undefined, totals));
  const chart = mount();

  expect(await within(chart).findByText("Comparison unavailable")).toBeVisible();
  expect(within(chart).getByTestId(plot)).toBeInTheDocument();
  expect(chart).not.toHaveTextContent(/K\s*42\.75|25\.40/);
  expectReads([true]);
});

it("shows grouped zero versus last year's activity even when the current chart has no groups", async () => {
  fetchReport.mockResolvedValueOnce(success({ ...pair, current: { ...pair.current, value: money("0.00") } }, [], undefined,
    { primary: 0 }));
  const chart = mount(<CustomChartWidget config={{ ...config, groupBy: "tag", showComparison: true }} />);
  const section = await within(chart).findByRole("region", { name: comparisonTitle });

  expectPeriod(section, "Current expense tag total", /K\s*0\.00/, ["2024-01-01", "2024-02-29"]);
  expectPeriod(section, "Last year's expense tag total", /-K\s*25\.40/, ["2023-01-01", "2023-02-28"]);
  expect(within(chart).getByText("No data for this chart")).toBeVisible();
  expect(within(chart).queryByTestId(plot)).not.toBeInTheDocument();
  expect(chart).not.toHaveTextContent(/Average/);
  expectReads([true], { ...groupParams, groupBy: "tag" });
});

it("labels K56 in expense tag totals when the three underlying transactions total K38", async () => {
  // The spending-source-scope witness counts K18 in both tags and K12 + K8 once in Untagged.
  const data = [
    { label: "Untagged", primary: 20 },
    { label: "Reader tag", primary: 18 },
    { label: "Reader historical tag", primary: 18 },
  ];
  fetchReport.mockResolvedValueOnce(success({ ...pair, current: { ...pair.current, value: money("56.00") } },
    data, undefined, { primary: 56, average: 18.67 }));
  const chart = mount(<CustomChartWidget config={{ ...config, groupBy: "tag", showComparison: true }} />);
  const section = await within(chart).findByRole("region", { name: comparisonTitle });

  expectPeriod(section, "Current expense tag total", /K\s*56\.00/, ["2024-01-01", "2024-02-29"]);
  expectPeriod(section, "Last year's expense tag total", /-K\s*25\.40/, ["2023-01-01", "2023-02-28"]);
  expect(within(section).getByText(/once per tag in this household.*once in Untagged.*differ from total spending/i)).toBeVisible();
  expect(section).not.toHaveTextContent(/K\s*38\.00/);
  expect(within(chart).getByTestId(plot)).toHaveTextContent(JSON.stringify(data));
  expectReads([true], { ...groupParams, groupBy: "tag" });
});

it("labels each period as an income tag total when income is grouped by tag", async () => {
  fetchReport.mockResolvedValueOnce(success({ ...pair, metric: "income", current: { ...pair.current, value: money("18.00") },
    previous: { ...pair.previous, value: money("12.00") } }, [{ label: "Reader tag", primary: 18 }], undefined,
  { primary: 18, average: 18 }));
  const chart = mount(<CustomChartWidget config={{ ...config, primaryMetric: "income", groupBy: "tag", showComparison: true }} />);
  const section = await within(chart).findByRole("region", { name: "Comparison (income)" });

  expectPeriod(section, "Current income tag total", /K\s*18\.00/, ["2024-01-01", "2024-02-29"]);
  expectPeriod(section, "Last year's income tag total", /K\s*12\.00/, ["2023-01-01", "2023-02-28"]);
  expect(within(section).getByText(/once per tag in this household.*once in Untagged.*differ from total income/i)).toBeVisible();
  expectReads([true], { ...groupParams, groupBy: "tag", primaryMetric: "income" });
});

it.each([17.5, "17.5"])("requires numeric percentage points for the weighted savings-rate comparison (%s)", async currentRate => {
  fetchReport.mockResolvedValueOnce(success({ ...pair, metric: "savingsRate", current: { ...pair.current, value: currentRate },
    previous: { ...pair.previous, value: -4.25 } }, [{ label: "Jan", primary: -20 }, { label: "Feb", primary: 40 }],
  undefined, { primary: 17.5 }));
  const chart = mount(<CustomChartWidget config={{ ...config, primaryMetric: "savingsRate", secondaryMetric: undefined,
    showAverage: false, showComparison: true }} />);

  if (typeof currentRate === "number") {
    const section = await within(chart).findByRole("region", { name: "Comparison (savings rate)" });
    expectPeriod(section, "Current", /17\.5%/, ["2024-01-01", "2024-02-29"]);
    expectPeriod(section, "Last year", /-4\.25%/, ["2023-01-01", "2023-02-28"]);
  } else {
    expect(await within(chart).findByText("Comparison unavailable")).toBeVisible();
    expect(chart).not.toHaveTextContent(/17\.5%|-4\.25%/);
  }
  const { secondaryMetric: _secondary, ...rateParams } = baseParams;
  expectReads([true], { ...rateParams, primaryMetric: "savingsRate" });
});

it.each(["dated", "missing date", "prior date beyond the range", "different current date", "different current amount",
  "incomplete metadata"] as const)(
  "binds net-worth comparison to the dated balance metadata and the covered periods (%s)", async state => {
    const recorded: AnnualNetWorth = { status: "recorded", value: money("0.00"), asOf: "2024-02-18", change: null };
    const incomplete: AnnualNetWorth = { status: "incomplete", value: null, asOf: null, change: null };
    const netWorthPair = {
      ...pair, metric: "netWorth",
      current: { ...pair.current, asOf: state === "different current date" ? "2024-02-19" : recorded.asOf,
        value: money(state === "different current amount" ? "2" : "0") },
      previous: { ...pair.previous, asOf: state === "missing date" ? undefined
        : state === "prior date beyond the range" ? "2023-03-01" : "2023-02-16", value: money("-25.40") },
    };
    fetchReport.mockResolvedValueOnce(success(netWorthPair, [{ label: "Feb", primary: 0 }],
      state === "incomplete metadata" ? incomplete : recorded, { primary: 0 }));
    const chart = mount(<CustomChartWidget config={{ ...config, primaryMetric: "netWorth", secondaryMetric: undefined,
      showAverage: false, showComparison: true }} />);

    if (state === "dated") {
      const section = await within(chart).findByRole("region", { name: "Comparison (net worth)" });
      expectPeriod(section, "Current", /K\s*0\.00/, ["2024-01-01", "2024-02-29", "2024-02-18"]);
      expectPeriod(section, "Last year", /-K\s*25\.40/, ["2023-01-01", "2023-02-28", "2023-02-16"]);
    } else if (state === "incomplete metadata") {
      expect(await within(chart).findByText("Net worth unavailable")).toBeVisible();
      expectHidden(chart);
    } else {
      expect(await within(chart).findByText("Comparison unavailable")).toBeVisible();
      expect(within(chart).getByTestId(plot)).toBeInTheDocument();
      expect(chart).not.toHaveTextContent(/25\.40/);
    }
    const { secondaryMetric: _secondary, ...worthParams } = baseParams;
    expectReads([true], { ...worthParams, primaryMetric: "netWorth" });
  },
);

it("refreshes the enabled current-year comparison on a household day change without changing its wire range", async () => {
  vi.setSystemTime(new Date("2024-02-27T21:59:00Z"));
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success({
    ...pair, current: { ...pair.current, to: "2024-02-27" }, previous: { ...pair.previous, to: "2023-02-27" },
  })).mockReturnValueOnce(pending.promise);
  const chart = mount();
  await within(chart).findByRole("region", { name: comparisonTitle });
  expectReads([true]);

  act(() => {
    vi.setSystemTime(new Date("2024-02-27T22:01:00Z"));
    window.dispatchEvent(new Event("focus"));
  });
  await waitFor(() => expectReads([true, true]));
  expectHidden(chart);
  await act(async () => pending.resolve(success({ ...pair, current: { ...pair.current, to: "2024-02-28" } })));
  const section = await within(chart).findByRole("region", { name: comparisonTitle });
  expectPeriod(section, "Current", /K\s*42\.75/, ["2024-01-01", "2024-02-28"]);
});

it("refreshes exactly once at UTC midnight for a legacy household whose display day stays the same", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2024-02-28T23:59:59.900Z") });
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone("Africa/Lusaka");
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success({ ...pair, current: { ...pair.current, to: "2024-02-28" } }))
    .mockReturnValueOnce(pending.promise);
  const chart = mount();

  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  const before = within(chart).getByRole("region", { name: comparisonTitle });
  expectPeriod(before, "Current", /K\s*42\.75/, ["2024-01-01", "2024-02-28"]);
  expect(calendarToday()).toBe("2024-02-29");
  expectReads([true]);

  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(calendarToday()).toBe("2024-02-29");
  expectReads([true, true]);
  expectHidden(chart);

  await act(async () => {
    pending.resolve(success());
    await vi.advanceTimersByTimeAsync(20);
  });
  const after = within(chart).getByRole("region", { name: comparisonTitle });
  expectPeriod(after, "Current", /K\s*42\.75/, ["2024-01-01", "2024-02-29"]);

  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(20);
  });
  expectReads([true, true]);
});

it("withdraws the warm comparison while paused, during refresh and after a refusal", async () => {
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success()).mockReturnValueOnce(pending.promise);
  const chart = mount();
  await within(chart).findByRole("region", { name: comparisonTitle });

  act(() => {
    onlineManager.setOnline(false);
    void client.invalidateQueries({ queryKey: leapDayKey, exact: true });
  });
  expect(await within(chart).findByRole("status")).toHaveTextContent(/Waiting for a connection/i);
  expectHidden(chart);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectReads([true, true]));
  expectHidden(chart);
  await act(async () => pending.resolve(Response.json({ success: false, error: { code: "FORBIDDEN" } }, { status: 403 })));
  expect(await within(chart).findByRole("alert")).toHaveTextContent("Unable to load custom chart");
  expectHidden(chart);
  expectReads([true, true]);
});
