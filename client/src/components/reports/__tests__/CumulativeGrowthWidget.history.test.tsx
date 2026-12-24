/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { protectedFetch } from "@/lib/protected-fetch";
import CumulativeGrowthWidget from "../CumulativeGrowthWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/lib/mockReportsData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  USE_MOCK_DATA: false,
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ timezone: "America/Los_Angeles" }),
}));
vi.mock("wouter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wouter")>()),
  useSearch: () => "?year=2026",
}));
vi.mock("@/components/ui/chart", () => ({
  ChartContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ChartTooltip: () => null,
  ChartTooltipContent: () => null,
  ChartLegend: () => null,
  ChartLegendContent: () => null,
}));

type ChartRow = Record<string, string | number | null>;
const chart = vi.hoisted(() => ({ rows: [] as ChartRow[] }));
vi.mock("recharts", () => ({
  AreaChart: ({ data, children }: { data: ChartRow[]; children: ReactNode }) => {
    chart.rows = data;
    return <div data-testid="cumulative-chart">{children}</div>;
  },
  XAxis: ({ dataKey, tickFormatter }: { dataKey: string; tickFormatter?: (value: string) => string }) => (
    <div data-testid="cumulative-labels">
      {chart.rows.map((row) => {
        const key = String(row[dataKey]);
        return <span key={key}>{tickFormatter?.(key) ?? key}</span>;
      })}
    </div>
  ),
  Area: ({ dataKey, connectNulls, dot }: { dataKey: string; connectNulls?: boolean; dot?: boolean | object }) => (
    <div data-testid={dataKey} data-connect-nulls={String(connectNulls)} data-has-dots={String(Boolean(dot))} />
  ),
  YAxis: () => null,
  CartesianGrid: () => null,
}));

let client: QueryClient;
let wasOnline: boolean;
beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  chart.rows = [];
});
afterEach(() => {
  cleanup();
  client.clear();
  onlineManager.setOnline(wasOnline);
  vi.mocked(protectedFetch).mockReset();
});

const money = (value: number) => ({ currency: "ZMW", amount: value.toFixed(2) });
const monthly: ReportsAnnualResponse["monthly"] = [
  { month: "Jan 2026", periodStart: "2026-01-01", monthIndex: 0, income: money(25) },
  { month: "Feb 2026", periodStart: "2026-02-01", monthIndex: 1, income: money(0) },
  { month: "Mar 2026", periodStart: "2026-03-01", monthIndex: 2, income: money(15) },
].map((month) => ({
  ...month, expenses: money(0), savingsContributions: money(0), netSavings: month.income,
  savingsRate: 0, netSavingsRate: 0, debtPaid: money(0), netWorthChange: money(0),
}));

const annualKey = reportKeys.annual({ year: 2026, timezone: "America/Los_Angeles" });
function annualResponse(cumulativeSeries: ReportsAnnualResponse["cumulativeSeries"]) {
  return Response.json({
    success: true, data: { year: 2026, baseCurrency: "ZMW", monthly, cumulativeSeries },
  });
}

function deferAnnualReply() {
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { respond = resolve; });
  vi.mocked(protectedFetch).mockReturnValueOnce(pending);
  return respond;
}

function showChart(cumulativeSeries: ReportsAnnualResponse["cumulativeSeries"]) {
  vi.mocked(protectedFetch).mockImplementation(async (input) => {
    const url = new URL(String(input), "https://capital.test");
    expect(url.pathname).toBe("/api/reports/annual");
    expect(url.searchParams.get("year")).toBe("2026");
    return annualResponse(cumulativeSeries);
  });
  render(<QueryClientProvider client={client}><CumulativeGrowthWidget /></QueryClientProvider>);
}

it("plots the reported month labels and keeps a gap before a recorded zero", async () => {
  showChart([
    { id: "Income", data: [
      { x: "Jan 2026", y: money(25) }, { x: "Feb 2026", y: money(25) }, { x: "Mar 2026", y: money(40) },
    ] },
    { id: "NetWorth", data: [{ x: "Jan 2026", y: money(100) }, { x: "Mar 2026", y: money(0) }] },
  ]);
  await screen.findByTestId("cumulative-chart");

  expect(Array.from(screen.getByTestId("cumulative-labels").children, (label) => label.textContent))
    .toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
  expect(chart.rows).toMatchObject([
    { x: "2026-01-01", Income: 25, NetWorth: 100 },
    { x: "2026-02-01", Income: 25, NetWorth: null },
    { x: "2026-03-01", Income: 40, NetWorth: 0 },
  ]);
  expect(screen.getByTestId("NetWorth")).toHaveAttribute("data-connect-nulls", "false");
  expect(screen.getByTestId("NetWorth")).toHaveAttribute("data-has-dots", "true");
});

it("shows a real zero from the flow series even when there are no captures", async () => {
  showChart([
    { id: "Income", data: [{ x: "Jan 2026", y: money(0) }] },
    { id: "NetWorth", data: [] },
  ]);
  await screen.findByTestId("cumulative-chart");

  expect(chart.rows[0]).toMatchObject({ x: "2026-01-01", Income: 0 });
  expect(screen.queryByTestId("NetWorth")).toBeNull();
});

it("shows the empty state when the report has month labels but no points", async () => {
  showChart([{ id: "Income", data: [] }, { id: "NetWorth", data: [] }]);

  expect(await screen.findByText("No data for this year. Add transactions or change the year.")).toBeVisible();
  expect(screen.queryByTestId("cumulative-chart")).toBeNull();
});

it.each([
  { status: 403, code: "FORBIDDEN" },
  { status: 422, code: "FINANCIAL_DATA_UNAVAILABLE" },
])("withdraws the warm chart on $status and retries the same annual read", async ({ status, code }) => {
  showChart([{ id: "NetWorth", data: [{ x: "Jan 2026", y: money(9417) }] }]);
  await screen.findByTestId("cumulative-chart");
  expect(chart.rows[0]).toMatchObject({ NetWorth: 9417 });

  const warmData = client.getQueryData(annualKey);
  expect(warmData).toBeDefined();
  const requestUrl = vi.mocked(protectedFetch).mock.calls[0]?.[0];
  const replyWithRefusal = deferAnnualReply();
  act(() => { void client.invalidateQueries({ queryKey: annualKey, exact: true }); });
  await screen.findByRole("status", { name: "Loading cumulative growth" });
  expect(screen.queryByTestId("cumulative-chart")).toBeNull();

  const rawMessage = "Private report detail";
  await act(async () => replyWithRefusal(Response.json({
    success: false, error: { code, message: rawMessage },
  }, { status })));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load cumulative growth");
  expect(alert).not.toHaveTextContent(rawMessage);
  expect(screen.queryByTestId("cumulative-chart")).toBeNull();
  expect(client.getQueryData(annualKey)).toBe(warmData);

  const replyWithFreshData = deferAnnualReply();
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await screen.findByRole("status", { name: "Loading cumulative growth" });
  expect(screen.queryByTestId("cumulative-chart")).toBeNull();
  await act(async () => replyWithFreshData(annualResponse([
    { id: "NetWorth", data: [{ x: "Jan 2026", y: money(0) }] },
  ])));

  await screen.findByTestId("cumulative-chart");
  expect(chart.rows[0]).toMatchObject({ NetWorth: 0 });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(vi.mocked(protectedFetch).mock.calls.map(([url]) => url)).toEqual([
    requestUrl, requestUrl, requestUrl,
  ]);
});

it("keeps the previous chart hidden while an offline refresh is paused", async () => {
  showChart([{ id: "Income", data: [{ x: "Jan 2026", y: money(9317) }] }]);
  await screen.findByTestId("cumulative-chart");
  expect(chart.rows[0]).toMatchObject({ Income: 9317 });
  const replyWithFreshData = deferAnnualReply();

  act(() => {
    onlineManager.setOnline(false);
    void client.invalidateQueries({ queryKey: annualKey, exact: true });
  });
  await screen.findByRole("status", { name: "Loading cumulative growth" });
  expect(client.getQueryState(annualKey)?.fetchStatus).toBe("paused");
  expect(vi.mocked(protectedFetch)).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("cumulative-chart")).toBeNull();

  act(() => onlineManager.setOnline(true));
  await act(async () => replyWithFreshData(annualResponse([
    { id: "Income", data: [{ x: "Jan 2026", y: money(24) }] },
  ])));
  await screen.findByTestId("cumulative-chart");
  expect(chart.rows[0]).toMatchObject({ Income: 24 });
  expect(vi.mocked(protectedFetch)).toHaveBeenCalledTimes(2);
});
