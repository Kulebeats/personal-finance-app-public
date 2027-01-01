import type { ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { PerformanceDataPoint } from "@shared/investment-performance";
import { investmentKeys } from "@/hooks/investments/keys";
import Investments from "@/pages/Investments";

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ status: null, lifetime: null }) }));

// Keep the mounted page and chart props real. Replace SVG layout, which needs browser dimensions.
vi.mock("recharts", async importOriginal => ({
  ...await importOriginal<typeof import("recharts")>(),
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AreaChart: ({ children, data }: { children: ReactNode; data: PerformanceDataPoint[] }) => (
    <svg data-testid="portfolio-history-chart">
      <text>{data.map(point => point.date).join(", ")}</text>
      {children}
    </svg>
  ),
  Area: ({ dataKey }: { dataKey: string }) => <g data-testid="history-series" data-series={dataKey} />,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}));

const LOAD = "Loading portfolio history…";
const EMPTY = "No portfolio history for this period.";
const FAILED = "Couldn’t load portfolio history.";
const diagnostic = "Internal synthetic holdings-history detail";
const PERFORMANCE = "/api/investments/analytics/performance";
const periods = ["1M", "3M", "YTD", "1Y", "ALL"] as const;
const monthly = [{ date: "2026-10-01", value: { amount: "90071992547409.93", currency: "USD" }, twrIndex: 100 }];
const quarterly = [{ date: "2026-08-04", value: { amount: "925.05", currency: "USD" } }];
const recovered = [{ date: "2026-09-03", value: { amount: "977.05", currency: "USD" } }];

let client: QueryClient;

function setup() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const history = vi.fn(async (_period: string | null) => Response.json(monthly));
  const requests: { path: string; method: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    requests.push({ path: url.pathname, method });
    if (method !== "GET") throw new Error(`Unexpected test write to ${url.pathname}`);
    if (url.pathname === PERFORMANCE) return history(url.searchParams.get("timeframe"));
    if (url.pathname === "/api/investments/holdings") return Response.json({ success: true, data: [] });
    if (url.pathname === "/api/investments/portfolio/summary") return Response.json({ success: true, data: {
      totalValue: { amount: "125.00", currency: "ZMW" }, totalCostBasis: { amount: "100.00", currency: "ZMW" },
      totalGainLoss: { amount: "25.00", currency: "ZMW" },
      totalGainLossPercent: 25,
    } });
    if (url.pathname === "/api/settings/display") return Response.json({ success: true, data: {
      settings: { userId: "synthetic-investor", currency: "ZMW", numberFormat: "EU" },
    } });
    throw new Error(`Unexpected test GET ${url.pathname}`);
  }));
  const user = userEvent.setup();
  const openPerformance = async () => {
    render(<QueryClientProvider client={client}><Investments /></QueryClientProvider>);
    await user.click(screen.getByRole("tab", { name: "Performance" }));
  };
  return { history, openPerformance, requests, user };
}

afterEach(() => {
  cleanup();
  client?.clear();
  vi.unstubAllGlobals();
});

const performance = () => within(screen.getByRole("tabpanel", { name: "Performance" }));

function expectPeriodControls(selected: (typeof periods)[number]) {
  const group = within(performance().getByRole("group", { name: "History period" }));
  for (const period of periods) {
    const button = group.getByRole("button", { name: period });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-pressed", String(period === selected));
  }
}

it("renders historical balances with one real series and keeps today's gain outside the chart", async () => {
  const { history, openPerformance } = setup();
  const first = Promise.withResolvers<Response>();
  history.mockReturnValueOnce(first.promise);
  await openPerformance();

  expect(performance().getByRole("status")).toHaveTextContent(LOAD);
  expect(performance().queryByText(EMPTY)).not.toBeInTheDocument();
  expect(performance().queryByRole("alert")).not.toBeInTheDocument();
  expect(performance().queryByTestId("portfolio-history-chart")).not.toBeInTheDocument();
  expectPeriodControls("1M");
  await act(async () => first.resolve(Response.json(monthly)));

  expect(await performance().findByText(monthly[0].date)).toBeVisible();
  expect(performance().getByRole("heading", { name: "Portfolio Performance" })).toBeVisible();
  expect(performance().getByRole("heading", { name: "Portfolio balance history" })).toBeVisible();
  expect(await performance().findByText("$90.071.992.547.409,93 on 2026-10-01")).toBeVisible();
  const series = performance().getAllByTestId("history-series");
  expect(series.map(area => area.getAttribute("data-series"))).toEqual(["plotValue"]);
  expect(await screen.findByText(/25\.0%/)).toBeVisible();
  expect(performance().queryByText(/%|LuSE|benchmark/i)).not.toBeInTheDocument();
  expectPeriodControls("1M");
  expect(history.mock.calls).toEqual([["1M"]]);
});

it("withdraws warm history on refusal and retries only the selected period", async () => {
  const { history, openPerformance, requests, user } = setup();
  await openPerformance();
  expect(await performance().findByText(monthly[0].date)).toBeVisible();

  history.mockResolvedValueOnce(Response.json(quarterly));
  await user.click(performance().getByRole("button", { name: "3M" }));
  expect(await performance().findByText(quarterly[0].date)).toBeVisible();
  const key = investmentKeys.performance("3M");
  history.mockResolvedValueOnce(Response.json({ success: false, error: { code: "FORBIDDEN", message: diagnostic } }, {
    status: 403,
  }));
  await act(async () => { await client.invalidateQueries({ queryKey: key, exact: true }); });

  expect(await performance().findByRole("alert")).toHaveTextContent(FAILED);
  expect(client.getQueryData(key)).toEqual(quarterly);
  expect(performance().queryByTestId("portfolio-history-chart")).not.toBeInTheDocument();
  expect(performance().queryByText(new RegExp(quarterly[0].date))).not.toBeInTheDocument();
  expect(performance().queryByText(EMPTY)).not.toBeInTheDocument();
  expect(screen.queryByText(new RegExp(diagnostic))).not.toBeInTheDocument();
  expectPeriodControls("3M");

  const retry = Promise.withResolvers<Response>();
  history.mockReturnValueOnce(retry.promise);
  await user.click(performance().getByRole("button", { name: /retry/i }));
  await waitFor(() => expect(history.mock.calls).toEqual([["1M"], ["3M"], ["3M"], ["3M"]]));
  expect(performance().queryByTestId("portfolio-history-chart")).not.toBeInTheDocument();
  expectPeriodControls("3M");
  await act(async () => retry.resolve(Response.json(recovered)));

  expect(await performance().findByText(recovered[0].date)).toBeVisible();
  expect(performance().queryByRole("alert")).not.toBeInTheDocument();
  expect(performance().queryByText(new RegExp(quarterly[0].date))).not.toBeInTheDocument();
  expectPeriodControls("3M");
  const historyMethods = requests.filter(request => request.path === PERFORMANCE).map(request => request.method);
  expect(historyMethods).toEqual(["GET", "GET", "GET", "GET"]);
  await user.click(screen.getByRole("tab", { name: "Holdings" }));
  expect(await screen.findByRole("heading", { name: "No Holdings Yet" })).toBeVisible();
});

it.each([
  { malformed: "wrapped history", body: { success: true, data: [] } },
  { malformed: "mixed reporting currencies", body: [...monthly, {
    date: "2026-10-02", value: { amount: "125.00", currency: "ZMW" },
  }] },
])("withholds $malformed until a real empty array arrives", async ({ body }) => {
  const { history, openPerformance, user } = setup();
  history.mockResolvedValueOnce(Response.json(body)).mockResolvedValueOnce(Response.json([]));
  await openPerformance();

  expect(await performance().findByRole("alert")).toHaveTextContent(FAILED);
  expect(performance().queryByText(EMPTY)).not.toBeInTheDocument();
  expect(performance().queryByTestId("portfolio-history-chart")).not.toBeInTheDocument();
  expectPeriodControls("1M");
  await user.click(performance().getByRole("button", { name: /retry/i }));

  expect(await performance().findByText(EMPTY, { exact: true })).toBeVisible();
  expect(performance().queryByRole("alert")).not.toBeInTheDocument();
  expect(performance().queryByTestId("portfolio-history-chart")).not.toBeInTheDocument();
  expectPeriodControls("1M");
  expect(history.mock.calls).toEqual([["1M"], ["1M"]]);
});
