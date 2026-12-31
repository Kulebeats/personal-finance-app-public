/** @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportsCustomResponse } from "@shared/reports";
import { CustomLineAreaChart } from "../CustomChartWidget/components/CustomLineAreaChart";

type ChartKind = "line" | "area";
type PlotRow = Record<string, unknown>;
type DataKey = string | ((row: PlotRow) => unknown);
type AxisProps = {
  dataKey: DataKey;
  allowDuplicatedCategory?: boolean;
  tickFormatter?: (value: unknown, index: number) => string;
};
type SeriesProps = { dataKey: DataKey; name?: string };
type ChartConfig = Record<string, { label?: ReactNode }>;

const renderer = vi.hoisted(() => ({
  chart: vi.fn<(kind: ChartKind, rows: PlotRow[]) => void>(),
  series: vi.fn<(kind: ChartKind, props: SeriesProps) => void>(),
  axis: vi.fn<(props: AxisProps) => void>(),
  config: vi.fn<(config: ChartConfig) => void>(),
}));

// Capture the rows and their real axis and series bindings without jsdom hit testing.
vi.mock("recharts", () => {
  const chart = (kind: ChartKind) => ({ data, children }: { data: PlotRow[]; children: ReactNode }) => {
    renderer.chart(kind, data);
    return <>{children}</>;
  };
  const series = (kind: ChartKind) => (props: SeriesProps) => {
    renderer.series(kind, props);
    return null;
  };
  return {
    LineChart: chart("line"),
    AreaChart: chart("area"),
    Line: series("line"),
    Area: series("area"),
    XAxis: (props: AxisProps) => { renderer.axis(props); return null; },
    YAxis: () => null,
    CartesianGrid: () => null,
  };
});

vi.mock("@/components/ui/chart", () => ({
  ChartContainer: ({ config, children }: { config: ChartConfig; children: ReactNode }) => {
    renderer.config(config);
    return <>{children}</>;
  },
  ChartTooltip: () => null,
  ChartTooltipContent: () => null,
  ChartLegend: () => null,
  ChartLegendContent: () => null,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function read(row: PlotRow, key: DataKey) {
  return typeof key === "function" ? key(row) : row[key];
}

function plot(kind: ChartKind, chartData: ReportsCustomResponse["data"], secondaryMetric?: string) {
  render(<CustomLineAreaChart activeChartType={kind} chartData={chartData} primaryMetric="expenses"
    secondaryMetric={secondaryMetric} formatValue={String} />);

  const chart = renderer.chart.mock.lastCall;
  const axis = renderer.axis.mock.lastCall?.[0];
  if (!chart || !axis) throw new Error("Expected a custom chart with an X axis");
  expect(chart[0]).toBe(kind);
  const rows = chart[1];
  const series = renderer.series.mock.calls.map(([seriesKind, props]) => {
    expect(seriesKind).toBe(kind);
    return props;
  });
  const keys = series.map(({ dataKey }) => dataKey);
  const config = renderer.config.mock.lastCall?.[0];
  const metricLabels = series.map(({ name, dataKey }) =>
    name ?? (typeof dataKey === "string" ? config?.[dataKey]?.label ?? dataKey : undefined));

  const categories = rows.map(row => read(row, axis.dataKey));
  const labels = categories.map((value, index) => axis.tickFormatter?.(value, index) ?? value);
  const amounts = rows.map(row => keys.map(key => read(row, key)));
  return { labels, amounts, keys, metricLabels, categories, allowDuplicatedCategory: axis.allowDuplicatedCategory };
}

const timeSeries = [
  { label: "Jan 2025", primary: -12.5, secondary: 0 },
  { label: "Feb 2025", primary: 0, secondary: 37.25 },
];

describe.each(["line", "area"] as const)("custom %s chart points", kind => {
  it("plots a named merchant and the no-merchant bucket as separate points with the same label", () => {
    const { labels, amounts, categories, allowDuplicatedCategory } = plot(kind, [
      { groupKey: "b7c432b2-af89-48e5-8242-7c032d6a2a10", label: "No merchant", primary: 41.5 },
      { groupKey: "no-merchant", label: "No merchant", primary: 19.25 },
    ]);

    expect(labels).toEqual(["No merchant", "No merchant"]);
    expect(amounts).toEqual([[41.5], [19.25]]);
    if (categories[0] === categories[1]) expect(allowDuplicatedCategory).not.toBe(false);
  });

  it("keeps two metrics, their values, and their labels in time-series order", () => {
    const { labels, amounts, metricLabels, keys } = plot(kind, timeSeries, "income");

    expect(labels).toEqual(["Jan 2025", "Feb 2025"]);
    expect(metricLabels).toEqual(["expenses", "income"]);
    expect(new Set(keys).size).toBe(2);
    expect(amounts).toEqual([[-12.5, 0], [0, 37.25]]);
  });

  it("keeps both value columns when both configured metrics have the same name", () => {
    const { amounts, keys } = plot(kind, timeSeries, "expenses");

    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(amounts).toEqual([[-12.5, 0], [0, 37.25]]);
  });
});
