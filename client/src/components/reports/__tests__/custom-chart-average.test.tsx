/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { CustomChartConfig, ReportsCustomResponse } from "@shared/reports";
import { protectedFetch } from "@/lib/protected-fetch";
import { CustomChartBuilderModal } from "../CustomChartBuilderModal";
import CustomChartWidget from "../CustomChartWidget";
import { ComboChart } from "../shared/ComboChart";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({ useHousehold: () => ({ data: { household: { currency: "GBP" } } }) }));
vi.mock("@/contexts/SettingsContext", async original => ({
  ...await original<typeof import("@/contexts/SettingsContext")>(),
  useFormatters: () => ({ formatCurrency: (value: number) => `USD ${value.toFixed(2)}` }),
}));

vi.mock("recharts", async original => {
  const charts = await original<typeof import("recharts")>();
  // Measure the real chart in jsdom and record the value passed into its real ReferenceLine.
  class ObservedReferenceLine extends charts.ReferenceLine {
    override render() {
      return <g data-testid="average-reference" data-x={this.props.x} data-y={this.props.y}>{super.render()}</g>;
    }
  }
  return {
    ...charts,
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) => (
      <div data-testid="average-plot">{cloneElement(children, { width: 600, height: 340 })}</div>
    ),
    ReferenceLine: ObservedReferenceLine,
  };
});

const fetchReport = vi.mocked(protectedFetch);
const savedConfig = {
  id: "c1",
  name: "Household spending",
  chartType: "bar",
  primaryMetric: "expenses",
  secondaryMetric: "income",
  period: "monthly",
  order: 0,
} satisfies CustomChartConfig;
const rows = [
  { label: "Jan", primary: 14.6, secondary: 100 },
  { label: "Feb", primary: 65.4, secondary: 200 },
];
// The plotted primary mean is 40 and the full report total is 912.34.
const reportAverage = 35.42;
const moneySummary = /Average \(expenses\)\s*:?\s*£35\.42/i;
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  client?.clear();
  fetchReport.mockReset();
});

function renderReport(children: ReactNode) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

function answerReport(
  totals: { primary: number; average?: unknown } = { primary: 912.34, average: reportAverage },
  data: ReportsCustomResponse["data"] = rows,
) {
  fetchReport.mockImplementation(async input => {
    const url = new URL(String(input), "https://example.test");
    if (url.pathname !== "/api/reports/custom") throw new Error(`Unexpected report read: ${input}`);
    const config = {
      name: savedConfig.name,
      chartType: url.searchParams.get("chartType"),
      primaryMetric: url.searchParams.get("primaryMetric"),
    };
    return Response.json({ success: true, data: { config, data, totals } });
  });
}

async function getReadyChart() {
  const chart = screen.getByRole("region", { name: savedConfig.name });
  await within(chart).findByTestId("average-plot");
  return chart;
}

async function switchLocalChart(chart: HTMLElement, label: "Combo" | "Stacked") {
  const option = within(chart).getByRole("radio", { name: `Switch to ${label} chart` });
  expect(option).not.toBeChecked();
  expect(fetchReport).toHaveBeenCalledTimes(1);
  const url = new URL(String(fetchReport.mock.calls[0][0]), "https://example.test");
  expect(url.searchParams.get("chartType")).toBe("bar");

  await userEvent.setup().click(option);
  expect(option).toBeChecked();
  await within(chart).findByTestId("average-plot");
  expect(fetchReport).toHaveBeenCalledTimes(1);
}

function expectSummary(chart: HTMLElement, text: RegExp) {
  const matches = (element: Element) => text.test(element.textContent ?? "");
  const candidates = within(chart).getAllByText((_text, element) =>
    !!element && matches(element) && !Array.from(element.children).some(matches));
  expect(candidates[0]).toBeVisible();
}

function expectReference(chart: HTMLElement, axis: "x" | "y", value: number) {
  const reference = within(chart).getByTestId("average-reference");
  expect(reference).toHaveAttribute(`data-${axis}`, String(value));
  const otherAxis = axis === "x" ? "y" : "x";
  expect(reference).not.toHaveAttribute(`data-${otherAxis}`);
  const line = reference.querySelector(".recharts-reference-line-line");
  expect(line).toBeInTheDocument();
  expect(line?.getAttribute(`${axis}1`)).toBe(line?.getAttribute(`${axis}2`));
  expect(line?.getAttribute(`${otherAxis}1`)).not.toBe(line?.getAttribute(`${otherAxis}2`));
}

it.each([
  ["bar", "y"], ["horizontal_bar", "x"], ["line", "y"], ["area", "y"],
] as const)("shows the household-money average on the %s chart's %s axis", async (chartType, axis) => {
  answerReport();
  renderReport(<CustomChartWidget config={{ ...savedConfig, chartType, showAverage: true }} />);
  const chart = await getReadyChart();
  expectSummary(chart, moneySummary);
  expectReference(chart, axis, reportAverage);
});

it.each(["Combo", "Stacked"] as const)("keeps the household-money average on the local %s chart", async label => {
  answerReport();
  renderReport(<CustomChartWidget config={{ ...savedConfig, showAverage: true }} />);
  const chart = await getReadyChart();

  await switchLocalChart(chart, label);
  expectSummary(chart, moneySummary);
  expectReference(chart, "y", reportAverage);
});

it("shows the average for a saved pie without adding a reference line", async () => {
  answerReport();
  renderReport(<CustomChartWidget config={{ ...savedConfig, chartType: "pie", showAverage: true }} />);
  const chart = await getReadyChart();
  expectSummary(chart, moneySummary);
  expect(within(chart).queryByTestId("average-reference")).not.toBeInTheDocument();
});

it.each([
  [0, /Average \(expenses\)\s*:?\s*£0\.00/i],
  [-12.5, /Average \(expenses\)\s*:?\s*-£12\.50/i],
] as const)("shows a finite primary average of %s", async (average, text) => {
  answerReport({ primary: 500, average }, [{ ...rows[0], primary: -20 }, rows[1]]);
  renderReport(<CustomChartWidget config={{ ...savedConfig, chartType: "line", showAverage: true }} />);
  const chart = await getReadyChart();
  expectSummary(chart, text);
  expectReference(chart, "y", average);
});

it.each([
  { state: "missing", average: undefined },
  { state: "unusable", average: "35.42" },
])("shows a $state primary average as unavailable on a custom combo chart", async ({ average }) => {
  answerReport({ primary: 912.34, average });
  renderReport(<CustomChartWidget config={{ ...savedConfig, showAverage: true }} />);
  const chart = await getReadyChart();
  await switchLocalChart(chart, "Combo");
  expectSummary(chart, /Average(?: \(expenses\))?\s*[:—-]?\s*(?:is\s+)?unavailable/i);
  expect(within(chart).queryByTestId("average-reference")).not.toBeInTheDocument();
});

it("shows the weighted overall savings rate from the report total", async () => {
  answerReport({ primary: 17.5, average: 10 }, [{ label: "Jan", primary: -20 }, { label: "Feb", primary: 40 }]);
  renderReport(<CustomChartWidget config={{ ...savedConfig, primaryMetric: "savingsRate", secondaryMetric: undefined,
    chartType: "bar", showAverage: true }} />);
  const chart = await getReadyChart();
  expectSummary(chart, /Overall savings rate\s*:?\s*17\.5%/i);
  expectReference(chart, "y", 17.5);
});

it.each([false, undefined])("omits a custom combo average when showAverage is %s", async showAverage => {
  answerReport();
  const config = { ...savedConfig, ...(showAverage === false ? { showAverage } : {}) };
  renderReport(<CustomChartWidget config={config} />);
  const chart = await getReadyChart();
  await switchLocalChart(chart, "Combo");
  expect(chart).not.toHaveTextContent(/Average|Avg:/i);
  expect(within(chart).queryByTestId("average-reference")).not.toBeInTheDocument();
});

it("toggles the average in the same preview without refetching or saving", async () => {
  answerReport();
  const onSave = vi.fn();
  renderReport(<CustomChartBuilderModal open initialConfig={savedConfig} onOpenChange={vi.fn()} onSave={onSave} />);
  const dialog = screen.getByRole("dialog", { name: "Edit Custom Chart" });
  const toggle = within(dialog).getByRole("checkbox", { name: "Show Average" });
  const preview = await getReadyChart();
  const initialReads = fetchReport.mock.calls.length;
  expect(toggle).not.toBeChecked();
  expect(preview).not.toHaveTextContent(/Average|Avg:/i);
  expect(within(preview).queryByTestId("average-reference")).not.toBeInTheDocument();

  const user = userEvent.setup();
  await user.click(toggle);
  expect(toggle).toBeChecked();
  expectSummary(preview, moneySummary);
  expectReference(preview, "y", reportAverage);

  await user.click(toggle);
  expect(toggle).not.toBeChecked();
  expect(preview).not.toHaveTextContent(/Average|Avg:/i);
  expect(within(preview).queryByTestId("average-reference")).not.toBeInTheDocument();
  expect(fetchReport).toHaveBeenCalledTimes(initialReads);
  expect(onSave).not.toHaveBeenCalled();
});

it("retains the computed-average default for the shared ComboChart", () => {
  render(<ComboChart data={rows} />);
  const chart = screen.getByRole("img", { name: /Combo chart/ });
  expectReference(chart, "y", 40);
  expect(within(chart).getByText("Avg: USD 40.00")).toBeVisible();
});
