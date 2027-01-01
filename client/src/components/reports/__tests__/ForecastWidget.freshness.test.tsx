/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportsCashflowResponse, ReportsNetWorthResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { protectedFetch } from "@/lib/protected-fetch";
import { ForecastWidget } from "../ForecastWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/lib/mockReportsData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  USE_MOCK_DATA: false,
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ timezone: "Africa/Lusaka" }),
  useFormatters: () => ({ formatCurrency: (amount: number) => String(amount) }),
}));
vi.mock("@/components/ui/chart", () => ({
  ChartContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ChartTooltip: () => null,
  ChartTooltipContent: () => null,
  ChartLegend: () => null,
  ChartLegendContent: () => null,
}));
vi.mock("recharts", () => ({
  LineChart: ({ data, children }: { data: unknown; children: ReactNode }) => (
    <div>
      <pre data-testid="forecast-points">{JSON.stringify(data)}</pre>
      {children}
    </div>
  ),
  Line: ({ dataKey, connectNulls }: { dataKey: string; connectNulls?: boolean }) => (
    <div data-testid="forecast-line" data-series={dataKey} data-connect-nulls={String(connectNulls)} />
  ),
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
}));

const forecastPath = "/api/reports/forecast";
const netWorthPath = "/api/reports/net-worth";
const cashflowPath = "/api/reports/cashflow";
const range = { from: "2025-04-01", to: "2026-03-15", interval: "month", baseCurrency: "ZMW" } as const;
const historyParams = { from: range.from, to: range.to, interval: range.interval, timezone: "Africa/Lusaka" } as const;
// Income and spending: the twelve full months before the current one.
const flowParams = { ...historyParams, from: "2025-03-01", to: "2026-02-28" } as const;
const amount = (value: number) => ({ currency: "ZMW", amount: value.toFixed(2) });
const ok = (data: unknown) => Response.json({ success: true, data });
const refuse = (status: number, code: string) =>
  Response.json({ success: false, error: { code, message: "Report unavailable" } }, { status });

function netWorth(history: number): ReportsNetWorthResponse {
  return {
    range,
    latest: { date: "2026-03-15", netWorth: amount(0), assets: amount(0), liabilities: amount(0) },
    series: [{
      id: "Net Worth",
      // Two January readings: only the later one stands for the month.
      data: [{ x: "2026-01-02", y: amount(5) }, { x: "2026-01-31", y: amount(history) }, { x: "2026-03-15", y: amount(0) }],
    }],
  };
}

function cashflow(history: number): ReportsCashflowResponse {
  const values = (income: number, expenses: number) => ({
    income: amount(income), expenses: amount(expenses), savings: amount(income - expenses),
    savingsRate: income ? (income - expenses) / income : 0, debt: amount(0),
  });
  return {
    range,
    totals: values(history, 71),
    series: [
      { periodStart: "2026-01-01", periodEnd: "2026-01-31", label: "Jan", ...values(history, 71) },
      { periodStart: "2026-02-01", periodEnd: "2026-02-28", label: "Feb", ...values(0, 0) },
    ],
  };
}

function forecast(metric: string | null, predicted: number) {
  return {
    metric,
    baseline: { months: 12, average: predicted, trend: 0 },
    confidenceLevel: 0.95,
    projection: [
      { month: "2026-04", predicted, lowerBound: null, upperBound: predicted === 0 ? 0 : predicted + 2 },
      { month: "2026-06", predicted: predicted + 1, lowerBound: -2 },
    ],
  };
}

let client: QueryClient;
let requests: URL[];
let overrides: Map<string, Promise<Response>>;
let values: { history: number; forecast: number };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-15T12:00:00Z") });
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  requests = [];
  overrides = new Map();
  values = { history: 9301, forecast: 9401 };
  vi.mocked(protectedFetch).mockImplementation(async (input) => {
    const url = new URL(String(input), "https://capital.test");
    requests.push(url);
    const override = overrides.get(url.pathname);
    if (override) return override;
    if (url.pathname === netWorthPath) return ok(netWorth(values.history));
    if (url.pathname === cashflowPath) return ok(cashflow(values.history));
    if (url.pathname === forecastPath) return ok(forecast(url.searchParams.get("metric"), values.forecast));
    throw new Error("Unexpected report request " + url);
  });
});

afterEach(() => {
  cleanup();
  client.clear();
  vi.mocked(protectedFetch).mockReset();
  setHouseholdCalendarTimeZone(null);
  vi.useRealTimers();
});

function mountWidget() {
  render(<QueryClientProvider client={client}><ForecastWidget /></QueryClientProvider>);
}

function points() {
  return JSON.parse(screen.getByTestId("forecast-points").textContent ?? "null");
}

async function choose(control: number, option: string) {
  const user = userEvent.setup();
  const widget = screen.getByRole("region", { name: "Forecast" });
  await user.click(within(widget).getAllByRole("combobox")[control]);
  await user.click(await screen.findByRole("option", { name: option }));
}

function hold(path: string) {
  let resolve!: (response: Response) => void;
  overrides.set(path, new Promise<Response>((done) => { resolve = done; }));
  return resolve;
}

const cases = [
  { refusedPath: forecastPath, status: 422, code: "MISSING_FX_RATE", metric: "net-worth" },
  { refusedPath: netWorthPath, status: 403, code: "FORBIDDEN", metric: "net-worth" },
  { refusedPath: cashflowPath, status: 422, code: "FINANCIAL_DATA_UNAVAILABLE", metric: "income" },
] as const;

describe("Annual forecast report freshness", () => {
  it.each(cases)("withdraws both series when $refusedPath refuses and retries the same pair", async ({
    refusedPath, status, code, metric,
  }) => {
    mountWidget();
    await screen.findByTestId("forecast-points");
    expect(requests.map(({ pathname }) => pathname).sort()).toEqual([forecastPath, netWorthPath].sort());
    if (metric === "income") {
      await choose(0, "Income");
      await screen.findByTestId("forecast-points");
      await choose(1, "3m");
      await waitFor(() => expect(requests.some((url) => url.searchParams.get("projectionMonths") === "3")).toBe(true));
      await screen.findByTestId("forecast-points");
    }
    expect(points()).toEqual(expect.arrayContaining([
      expect.objectContaining({ x: "2026-01", History: 9301 }),
      expect.objectContaining({ x: "2026-04", Forecast: 9401 }),
    ]));

    const projectionMonths = metric === "income" ? 3 : 6;
    const activePath = metric === "income" ? cashflowPath : netWorthPath;
    const activeHistoryKey = metric === "income" ? reportKeys.cashflow(flowParams) : reportKeys.netWorth(historyParams);
    const forecastParams = { metric, projectionMonths, baselineMonths: 12, timezone: "Africa/Lusaka" };
    const forecastKey = reportKeys.forecast(forecastParams, "2026-03");
    const refusedKey = refusedPath === forecastPath ? forecastKey : activeHistoryKey;
    const warmData = client.getQueryData(refusedKey);
    expect(warmData).toBeDefined();
    const lastRequest = (path: string) => requests.filter((url) => url.pathname === path).at(-1)!;
    const originalForecast = lastRequest(forecastPath);
    const originalHistory = lastRequest(activePath);
    expect(Object.fromEntries(originalForecast.searchParams)).toEqual({ ...forecastParams, projectionMonths: String(projectionMonths), baselineMonths: "12" });
    expect(Object.fromEntries(originalHistory.searchParams)).toEqual(metric === "income" ? flowParams : historyParams);
    const requestCount = requests.length;

    const releaseRefusal = hold(refusedPath);
    act(() => { void client.invalidateQueries({ queryKey: refusedKey, exact: true }); });
    await screen.findByRole("status", { name: "Loading forecast" });
    expect(screen.queryByTestId("forecast-points")).toBeNull();
    await act(async () => releaseRefusal(refuse(status, code)));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unable to load forecast");
    expect(screen.queryByTestId("forecast-points")).toBeNull();
    expect(client.getQueryData(refusedKey)).toBe(warmData);

    values = { history: 231, forecast: 467 };
    const releaseForecast = hold(forecastPath);
    overrides.delete(activePath);
    await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(requests.slice(requestCount).map(String).sort()).toEqual([
      String(refusedPath === forecastPath ? originalForecast : originalHistory),
      String(originalForecast),
      String(originalHistory),
    ].sort()));
    await waitFor(() => expect(client.getQueryState(activeHistoryKey)?.fetchStatus).toBe("idle"));
    expect(await screen.findByRole("status", { name: "Loading forecast" })).toBeVisible();
    expect(screen.queryByTestId("forecast-points")).toBeNull();
    await act(async () => releaseForecast(ok(forecast(metric, values.forecast))));

    await screen.findByTestId("forecast-points");
    expect(points()).toEqual(expect.arrayContaining([
      expect.objectContaining({ x: "2026-01", History: 231 }),
      expect.objectContaining({ x: "2026-04", Forecast: 467 }),
    ]));
    expect(screen.queryByText(/9301|9401/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a refused inactive Net Worth query and selects the Cash Flow field for each metric", async () => {
    overrides.set(netWorthPath, Promise.resolve(refuse(403, "FORBIDDEN")));
    mountWidget();
    await screen.findByRole("alert");
    for (const [label, metric, history] of [["Income", "income", 9301], ["Expenses", "expenses", 71], ["Net Savings", "net-savings", 9230]] as const) {
      await choose(0, label);
      await waitFor(() => expect(lastForecastMetric()).toBe(metric));
      await screen.findByTestId("forecast-points");
      expect(points()).toEqual(expect.arrayContaining([
        expect.objectContaining({ x: "2026-01", History: history }),
        expect.objectContaining({ x: "2026-02", History: 0 }),
      ]));
      expect(screen.queryByRole("alert")).toBeNull();
    }
    expect(client.getQueryState(reportKeys.netWorth(historyParams))?.status).toBe("error");
    expect(requests.filter(({ pathname }) => pathname === netWorthPath)).toHaveLength(1);
  });

  it.each(["reopened", "left open", "still loading"] as const)("starts from the new household month when %s across midnight", async (state) => {
    vi.setSystemTime(new Date("2026-03-31T21:59:00Z")); // 23:59 in Lusaka
    mountWidget();
    await screen.findByTestId("forecast-points");
    const releaseMarch = state === "still loading" ? hold(forecastPath) : undefined;
    await choose(0, "Income");
    const incomeForecasts = () => requests.filter((url) => url.searchParams.get("metric") === "income");
    await waitFor(() => expect(incomeForecasts()).toHaveLength(1));
    if (!releaseMarch) await screen.findByTestId("forecast-points");

    overrides.delete(forecastPath);
    values = { history: 231, forecast: 467 };
    vi.setSystemTime(new Date("2026-03-31T22:01:00Z")); // 1 April in Lusaka
    if (state === "reopened") {
      cleanup();
      mountWidget();
      await choose(0, "Income");
    } else {
      act(() => { window.dispatchEvent(new Event("focus")); });
    }

    await waitFor(() => expect(incomeForecasts()).toHaveLength(2));
    const april = expect.arrayContaining([
      expect.objectContaining({ x: "2026-01", History: 231 }),
      expect.objectContaining({ x: "2026-04", Forecast: 467 }),
    ]);
    await waitFor(() => expect(points()).toEqual(april));
    const cashflowRange = requests.filter(({ pathname }) => pathname === cashflowPath).at(-1)!.searchParams;
    expect([cashflowRange.get("from"), cashflowRange.get("to")]).toEqual(["2025-04-01", "2026-03-31"]);

    if (releaseMarch) {
      await act(async () => releaseMarch(ok(forecast("income", 1111))));
      expect(points()).toEqual(april);
    }
  });

  it.each([
    ["the server projected nothing", []],
    ["an earlier projection is still cached", forecast("net-worth", 9401).projection],
  ])("draws no forecast from a net worth that leaves investments out when %s", async (_case, projection) => {
    overrides.set(netWorthPath, Promise.resolve(ok({ ...netWorth(231), incomplete: true, omittedValuations: ["holdings"] })));
    overrides.set(forecastPath, Promise.resolve(ok({ ...forecast("net-worth", 1), projection })));
    mountWidget();
    await screen.findByTestId("forecast-points");
    expect(screen.getByText(/investment holdings have no current value/)).toBeTruthy();
    expect(points()).toEqual([
      { x: "2026-01", History: 231, Forecast: null, "Lower Bound": null, "Upper Bound": null },
      { x: "2026-02", History: null, Forecast: null, "Lower Bound": null, "Upper Bound": null },
      { x: "2026-03", History: 0, Forecast: null, "Lower Bound": null, "Upper Bound": null },
    ]);
  });

  it("shows an empty state when both successful reports have no points", async () => {
    overrides.set(netWorthPath, Promise.resolve(ok({ ...netWorth(0), series: [] })));
    overrides.set(forecastPath, Promise.resolve(ok({ ...forecast("net-worth", 0), projection: [] })));
    mountWidget();
    expect(await screen.findByText("No forecast data available")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("forecast-points")).toBeNull();
  });

  it("preserves actual zeroes and gaps within and between incomplete series", async () => {
    values.forecast = 0;
    mountWidget();
    await screen.findByTestId("forecast-points");
    expect(points()).toEqual([
      { x: "2026-01", History: 9301, Forecast: null, "Lower Bound": null, "Upper Bound": null },
      { x: "2026-02", History: null, Forecast: null, "Lower Bound": null, "Upper Bound": null },
      { x: "2026-03", History: 0, Forecast: null, "Lower Bound": null, "Upper Bound": null },
      { x: "2026-04", History: null, Forecast: 0, "Lower Bound": null, "Upper Bound": 0 },
      { x: "2026-05", History: null, Forecast: null, "Lower Bound": null, "Upper Bound": null },
      { x: "2026-06", History: null, Forecast: 1, "Lower Bound": -2, "Upper Bound": null },
    ]);
    expect(screen.getAllByTestId("forecast-line").map((line) => [
      line.getAttribute("data-series"), line.getAttribute("data-connect-nulls"),
    ])).toEqual([["History", "false"], ["Forecast", "false"], ["Lower Bound", "false"], ["Upper Bound", "false"]]);
  });
});

function lastForecastMetric() {
  return requests.filter(({ pathname }) => pathname === forecastPath).at(-1)?.searchParams.get("metric");
}
