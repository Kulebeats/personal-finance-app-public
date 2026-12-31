/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReportsCustomResponse } from "@shared/reports";
import { CustomLineAreaChart } from "../CustomChartWidget/components/CustomLineAreaChart";

// Supply only the dimensions that jsdom does not measure.
vi.mock("recharts", async original => ({
  ...await original<typeof import("recharts")>(),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
    cloneElement(children, { width: 600, height: 340 }),
}));

afterEach(cleanup);

function mount(chartType: "line" | "area", data: ReportsCustomResponse["data"], secondaryMetric?: string) {
  const { container } = render(<CustomLineAreaChart chartData={data} activeChartType={chartType}
    primaryMetric="expenses" secondaryMetric={secondaryMetric} formatValue={amount => amount.toFixed(2)} />);
  const plot = container.querySelector<HTMLElement>(".recharts-wrapper");
  if (!plot) throw new Error("Expected a custom chart plot");
  return plot;
}

function hover(plot: HTMLElement, fraction: number) {
  // A grid line gives the plot bounds without depending on which tick labels Recharts draws.
  const line = plot.querySelector(".recharts-cartesian-grid-horizontal line");
  const left = line?.getAttribute("x1");
  const right = line?.getAttribute("x2");
  if (left == null || right == null) throw new Error("Expected a horizontal grid line");
  const clientX = Number(left) + fraction * (Number(right) - Number(left));
  fireEvent.mouseLeave(plot);
  fireEvent.mouseEnter(plot, { clientX, clientY: 100 });

  const tooltip = plot.querySelector<HTMLElement>(".recharts-tooltip-wrapper");
  if (!tooltip) throw new Error("Expected a custom chart tooltip");
  return within(tooltip);
}

it.each(["line", "area"] as const)("shows each same-label group's own amount on the %s chart", chartType => {
  const plot = mount(chartType, [
    { groupKey: "b7c432b2-af89-48e5-8242-7c032d6a2a10", label: "No merchant", primary: 41.5 },
    { groupKey: "no-merchant", label: "No merchant", primary: 19.25 },
  ]);

  const first = hover(plot, 0.25);
  expect(first.getByText("No merchant", { exact: true })).toBeVisible();
  expect(first.getByText("expenses: 41.50", { exact: true })).toBeVisible();
  expect(first.queryByText("expenses: 19.25", { exact: true })).not.toBeInTheDocument();

  const second = hover(plot, 0.75);
  expect(second.getByText("No merchant", { exact: true })).toBeVisible();
  expect(second.getByText("expenses: 19.25", { exact: true })).toBeVisible();
  expect(second.queryByText("expenses: 41.50", { exact: true })).not.toBeInTheDocument();
});

it("labels two metrics in the legend and pairs them with signed and zero amounts in the tooltip", () => {
  const plot = mount("area", [
    { label: "Jan 2025", primary: -12.5, secondary: 0 },
    { label: "Feb 2025", primary: 0, secondary: 37.25 },
  ], "income");

  const legend = plot.querySelector<HTMLElement>(".recharts-legend-wrapper");
  if (!legend) throw new Error("Expected a comparison legend");
  expect(within(legend).getByText("expenses", { exact: true })).toBeVisible();
  expect(within(legend).getByText("income", { exact: true })).toBeVisible();

  const tooltip = hover(plot, 0.25);
  expect(tooltip.getByText("Jan 2025", { exact: true })).toBeVisible();
  expect(tooltip.getByText("expenses: -12.50", { exact: true })).toBeVisible();
  expect(tooltip.getByText("income: 0.00", { exact: true })).toBeVisible();
});
