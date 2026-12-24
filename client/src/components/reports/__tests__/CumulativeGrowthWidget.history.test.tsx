/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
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
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  chart.rows = [];
});
afterEach(() => {
  cleanup();
  client.clear();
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

function showChart(cumulativeSeries: ReportsAnnualResponse["cumulativeSeries"]) {
  vi.mocked(protectedFetch).mockImplementation(async (input) => {
    const url = new URL(String(input), "https://capital.test");
    expect(url.pathname).toBe("/api/reports/annual");
    expect(url.searchParams.get("year")).toBe("2026");
    return Response.json({
      success: true, data: { year: 2026, baseCurrency: "ZMW", monthly, cumulativeSeries },
    });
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
