import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement, ReactNode } from "react";
import type { ReportsCashflowResponse, ReportsNetWorthResponse } from "@shared/reports";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { reportKeys } from "@/hooks/use-reports";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import Reports from "@/pages/Reports";

vi.mock("wouter", async original => ({ ...(await original<typeof import("wouter")>()), useSearch: () => "year=2026" }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/reports/AnnualDashboard", () => ({ default: () => null }));
vi.mock("@/components/reports/WidgetGalleryModal", () => ({ WidgetGalleryModal: () => null }));
vi.mock("@/components/reports/WidgetOnboardingModal", () => ({ WidgetOnboardingModal: () => null }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useWidgetOnboarding: () => ({ hasCompletedSetup: true, isLoading: false }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
vi.mock("@/features/reports/hooks/useMerchantFilters", () => ({ useMerchantFilters: () => ({}) }));

// Supply the real chart's data keys and tooltip props without SVG measurement in jsdom.
vi.mock("recharts", async original => {
  const actual = await original<typeof import("recharts")>();
  const { Children, cloneElement, createContext, isValidElement, useContext } = await import("react");
  type Row = Record<string, unknown>;
  type Point = { name: string; dataKey: string; value: unknown; payload: Row };
  type TooltipProps = { active: boolean; label: string; payload: Point[] };
  const Chart = createContext({ rows: [] as Row[], axis: "", series: "" });
  const XAxis = ({ dataKey, tickFormatter }: { dataKey: string; tickFormatter?: (value: string, i: number) => string }) => (
    <ol aria-label="Plotted dates">{useContext(Chart).rows.map((row, i) => {
      const date = String(row[dataKey]);
      return <li key={i} data-source-date={date}>{tickFormatter ? tickFormatter(date, i) : date}</li>;
    })}</ol>
  );
  const Area = ({ dataKey }: { dataKey: string }) => (
    <ol aria-label="Plotted coordinates">{useContext(Chart).rows.map((row, i) => <li key={i}>{String(row[dataKey])}</li>)}</ol>
  );
  return {
    ...actual, Area, XAxis, CartesianGrid: () => null, YAxis: () => null,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <>{children}</>,
    AreaChart: ({ data, children }: { data: Row[]; children: ReactNode }) => {
      const props = Children.toArray(children).filter(isValidElement<{ dataKey?: string }>);
      const axis = props.find(child => child.type === XAxis)?.props.dataKey ?? "";
      const series = props.find(child => child.type === Area)?.props.dataKey ?? "";
      return <Chart.Provider value={{ rows: data, axis, series }}><section aria-label="Net worth plot">{children}</section></Chart.Provider>;
    },
    Tooltip: ({ content, formatter }: {
      content?: ReactElement<TooltipProps> | ((props: TooltipProps) => ReactNode);
      formatter?: (value: unknown, name: string, item: Point, index: number, items: Point[]) => ReactNode;
    }) => {
      const { rows, axis, series } = useContext(Chart);
      return rows.map((row, index) => {
        const label = String(row[axis]);
        const item = { name: series, dataKey: series, value: row[series], payload: row };
        const state = { active: true, label, payload: [item] };
        const formatted = typeof content === "function" ? content(state)
          : content ? cloneElement(content, state) : formatter?.(item.value, item.name, item, 0, [item]);
        return <div key={index} role="tooltip" aria-label={`Net worth point ${index + 1}`}>{formatted}</div>;
      });
    },
  };
});

const identity = { subject: "11111111-1111-4111-8111-111111111111", household: "22222222-2222-4222-8222-222222222222" };
const range = { from: "2026-01-01", to: "2026-12-31", interval: "month", baseCurrency: "ZMW" } as const;
const { from, to, interval } = range;
const params = { from, to, interval, timezone: "Africa/Lusaka" } as const;
const key = reportKeys.netWorth(params);
const currentDate = "2027-01-17";
const earlyDate = "2026-11-05";
const laterDate = "2026-11-28";
const internalDiagnostic = "Private brokerage and balance detail";
const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const json = (data: unknown) => Response.json({ success: true, data });
const unrelated: ReportsCashflowResponse = {
  range: { from, to, interval, baseCurrency: "USD" }, series: [],
  totals: { income: money("25.00", "USD"), expenses: money("15.00", "USD"), savings: money("10.00", "USD"),
    savingsRate: 40, debt: money("0.00", "USD") },
};

function current(incomplete?: boolean): ReportsNetWorthResponse {
  const partial = incomplete !== false;
  const amount = money(partial ? "750.00" : "770.00");
  return {
    range, historyCoverage: "current_only", ...(incomplete !== undefined && { incomplete }),
    omittedValuations: partial ? ["holdings"] : [],
    latest: { date: currentDate, netWorth: amount, assets: money(partial ? "1000.00" : "1020.00"), liabilities: money("250.00") },
    series: [{ id: "Net Worth", data: [{ x: currentDate, y: amount }] }],
  };
}

function snapshots(): ReportsNetWorthResponse {
  const point = (x: string, amount: string) => ({ x, y: money(amount) });
  return {
    range, historyCoverage: "snapshots",
    latest: { date: laterDate, netWorth: money("90071992547409.93"), assets: money("90071992547409.93"), liabilities: money("0.00") },
    series: [
      { id: "Net Worth", data: [point(earlyDate, "-90071992547409.93"), point(laterDate, "90071992547409.93")] },
      { id: "Assets", data: [point(earlyDate, "0.00"), point(laterDate, "90071992547409.93")] },
      { id: "Liabilities", data: [point(earlyDate, "90071992547409.93"), point(laterDate, "0.00")] },
    ],
  };
}

let client: QueryClient | undefined;
let rootClass: string;
beforeEach(() => {
  rootClass = document.documentElement.className;
  activateOperationLifetime(createOperationLifetime(identity));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${currentDate}T12:00:00Z`));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  setCalendarTimeZone(null);
  document.documentElement.className = rootClass;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function show(read: () => Response | Promise<Response>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  queryClient.setQueryData(reportKeys.cashflow(params), unrelated);
  const report = vi.fn((_url: URL, _init?: RequestInit) => read());
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === "/api/reports/net-worth") return report(url, init);
    if (url.pathname === "/api/reports/cashflow") return json(unrelated);
    if (url.pathname === "/api/settings/display") {
      return json({ settings: { userId: identity.subject, theme: "light", currency: "USD", numberFormat: "EU", timezone: params.timezone } });
    }
    throw new Error(`Unexpected read of ${url.pathname}`);
  });
  const user = userEvent.setup();
  render(<QueryClientProvider client={queryClient}><SettingsProvider><Router><Reports /></Router></SettingsProvider></QueryClientProvider>);
  await waitFor(() => expect(queryClient.getQueryData(["displaySettings"])).toMatchObject({ currency: "USD", numberFormat: "EU" }));
  await user.click(screen.getByRole("button", { name: "Net Worth report tab" }));
  return { queryClient, report, user };
}

const plottedDates = () => within(screen.getByRole("list", { name: "Plotted dates" })).getAllByRole("listitem");
const tooltip = (index: number) => screen.findByRole("tooltip", { name: `Net worth point ${index}` });
const notice = /investment holdings.*leaves them out/i;
const currentOnly = /no snapshots are available for this view/i;
const outsideRange = /current valuation falls outside the selected period/i;
const preciseRecordedAmount = "K90.071.992.547.409,93";

it.each([true, undefined])("shows an actual-date, partial current valuation for a historical request (%s)", async incomplete => {
  const view = await show(() => json(current(incomplete)));
  expect(await tooltip(1)).toHaveTextContent("K750,00");
  const dates = plottedDates();
  expect(dates).toHaveLength(1);
  expect(dates[0]).toHaveAttribute("data-source-date", currentDate);
  expect(dates[0]).toHaveTextContent(/2027-01-17|Jan(?:uary)?\s+17\b|\b17\s+Jan/i);
  expect(screen.getByText(notice)).toBeVisible();
  expect(screen.getByText(currentOnly)).toHaveTextContent(outsideRange);
  expect(screen.getByText(/current valuation only \(partial\) as of/i)).toHaveTextContent(currentDate);
  expect(screen.queryByText("View recorded values")).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip", { name: "Net worth point 2" })).not.toBeInTheDocument();
  const [url, init] = view.report.mock.calls[0];
  expect(Object.fromEntries(url.searchParams)).toEqual(params);
  expect(new Headers(init?.headers).get("x-capital-subject")).toBe(identity.subject);
  expect(new Headers(init?.headers).get("x-capital-household")).toBe(identity.household);
});

it("keeps a complete current valuation distinct from both history and a partial total", async () => {
  await show(() => json(current(false)));
  expect(await tooltip(1)).toHaveTextContent("K770,00");
  expect(screen.getByText(currentOnly)).toHaveTextContent(outsideRange);
  expect(screen.getByText(/current valuation only as of/i)).toHaveTextContent(currentDate);
  expect(screen.queryByText(notice)).not.toBeInTheDocument();
});

it("plots both recorded dates in the same month and formats exact signed cents from the report", async () => {
  const view = await show(() => json(snapshots()));
  expect(await tooltip(1)).toHaveTextContent(`-${preciseRecordedAmount}`);
  expect(await tooltip(2)).toHaveTextContent(preciseRecordedAmount);
  const dates = plottedDates();
  expect(dates).toHaveLength(2);
  expect(dates.map(point => point.getAttribute("data-source-date"))).toEqual([earlyDate, laterDate]);
  expect(dates[0]).toHaveTextContent(/2026-11-05|Nov(?:ember)?\s+0?5\b|\b0?5\s+Nov/i);
  expect(dates[1]).toHaveTextContent(/2026-11-28|Nov(?:ember)?\s+28\b|\b28\s+Nov/i);
  const coordinates = within(screen.getByRole("list", { name: "Plotted coordinates" })).getAllByRole("listitem");
  expect(coordinates.map(point => Math.sign(Number(point.textContent)))).toEqual([-1, 1]);
  await view.user.click(screen.getByText("View recorded values"));
  const recorded = within(await screen.findByRole("table", { name: "Net worth snapshots" }));
  expect(recorded.getByRole("row", { name: /2026-11-05/ })).toHaveTextContent(`-${preciseRecordedAmount}`);
  expect(recorded.getByRole("row", { name: /2026-11-28/ })).toHaveTextContent(preciseRecordedAmount);
  expect(screen.queryByText(currentOnly)).not.toBeInTheDocument();
  expect(screen.queryByText(notice)).not.toBeInTheDocument();
});

const contradictions: Record<string, (report: ReportsNetWorthResponse) => void> = {
  "wrong series currency": report => { report.series[0].data[0].y.currency = "USD"; },
  "different requested range": report => { report.range = { ...range, from: "2026-10-01" }; },
  "different requested interval": report => { report.range = { ...range, interval: "day" }; },
  "snapshot outside the range": report => { report.series[0].data[0].x = "2025-11-05"; },
  "latest is dated differently from the last point": report => { report.latest.date = "2026-11-29"; },
  "latest differs from the last point by one cent": report => { report.latest.netWorth.amount = "90071992547409.94"; },
};

it.each(Object.entries(contradictions))("withholds a contradictory net-worth reply: %s", async (_name, alter) => {
  const report = snapshots();
  alter(report);
  await show(() => json(report));
  expect(await screen.findByRole("alert")).toHaveTextContent(/net worth|failed to load report/i);
  expect(screen.queryByRole("region", { name: "Net worth plot" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /retry|try again/i })).toBeVisible();
});

it.each([{ label: "non-array series data", points: {} }, { label: "null point", points: [null] }])(
  "withholds malformed GET data with $label and offers a working retry", async ({ points }) => {
    const malformed = snapshots();
    Object.assign(malformed.series[0], { data: points });
    const view = await show(() => json(malformed));
    expect(await screen.findByRole("alert")).toHaveTextContent(/unable to load net worth/i);
    expect(screen.queryByRole("region", { name: "Net worth plot" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    view.report.mockImplementationOnce(() => json(snapshots()));
    await view.user.click(screen.getByRole("button", { name: /retry|try again/i }));
    expect(await tooltip(2)).toHaveTextContent(preciseRecordedAmount);
    expect(view.report).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

it("withholds cached snapshots after a refused read and retries the signed Net Worth request", async () => {
  const view = await show(() => json(snapshots()));
  await tooltip(2);
  view.report.mockImplementationOnce(() => Response.json({
    success: false, error: { code: "FORBIDDEN", message: internalDiagnostic },
  }, { status: 403 }));
  await act(async () => { await view.queryClient.invalidateQueries({ queryKey: key, exact: true }); });
  expect(await screen.findByRole("alert")).toHaveTextContent(/net worth|failed to load report/i);
  expect(screen.queryByText(internalDiagnostic)).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  const retry = Promise.withResolvers<Response>();
  view.report.mockImplementationOnce(() => retry.promise);
  try {
    await view.user.click(screen.getByRole("button", { name: /retry|try again/i }));
    await waitFor(() => expect(view.report).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("region", { name: "Net worth plot" })).not.toBeInTheDocument();
  } finally {
    await act(async () => { retry.resolve(json(current(false))); });
  }
  expect(await tooltip(1)).toHaveTextContent("K770,00");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  for (const [url, init] of view.report.mock.calls) {
    expect(Object.fromEntries(url.searchParams)).toEqual(params);
    expect(init?.method ?? "GET").toBe("GET");
    expect(new Headers(init?.headers).get("x-capital-subject")).toBe(identity.subject);
  }
});
