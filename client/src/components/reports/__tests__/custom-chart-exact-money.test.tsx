/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { AnnualNetWorth, CustomChartConfig, ReportsCustomResponse } from "@shared/reports";
import { protectedFetch } from "@/lib/protected-fetch";
import CustomChartWidget from "../CustomChartWidget";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/hooks/use-settings", () => ({ useHousehold: () => ({ data: { household: { currency: "ZMW" } } }) }));
vi.mock("@/contexts/SettingsContext", async original => ({
  ...await original<typeof import("@/contexts/SettingsContext")>(),
  useFormatters: () => ({ formatCurrency: (value: number) => `USD ${value.toFixed(2)}` }),
}));

// Fixed layout and static pie sectors let jsdom exercise the real Recharts tooltip payload.
vi.mock("recharts", async original => {
  const charts = await original<typeof import("recharts")>();
  return {
    ...charts,
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number; children?: ReactNode }> }) =>
      cloneElement(children, { width: 600, height: 340 }, Children.map(children.props.children, element =>
        isValidElement<{ isAnimationActive?: boolean }>(element) && element.type === charts.Pie
          ? cloneElement(element, { isAnimationActive: false }) : element)),
  };
});

const config = { id: "exact", name: "Exact expenses", chartType: "bar", primaryMetric: "expenses",
  groupBy: "merchant", showAverage: true, order: 0 } satisfies CustomChartConfig;
const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const first = "90071992547409.93";
const second = "90071992547409.94";
const firstText = "K 90,071,992,547,409.93";
const secondText = "K 90,071,992,547,409.94";
const rows = [
  { label: "No merchant", groupKey: "named-merchant", primary: Number(first) },
  { label: "No merchant", groupKey: "no-merchant", primary: Number(second) },
];
const points = rows.map(({ label, groupKey }, index) => ({ label, groupKey, primary: money(index === 0 ? first : second) }));
const exactTotals = { primary: money("180143985094819.87"), average: money(second) };
const numericTotals = { primary: Number(exactTotals.primary.amount), average: Number(second) };
const fetchReport = vi.mocked(protectedFetch);
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  client?.clear();
  fetchReport.mockReset();
});

function reply(data: ReportsCustomResponse["data"], totals: ReportsCustomResponse["totals"], exact?: unknown, netWorth?: AnnualNetWorth) {
  fetchReport.mockImplementationOnce(async input => {
    const params = new URL(String(input), "https://example.test").searchParams;
    return Response.json({ success: true, data: { config: { ...config, primaryMetric: params.get("primaryMetric"),
      chartType: params.get("chartType") }, data, totals, money: exact, netWorth } });
  });
}

type ChartKind = "bar" | "horizontal_bar" | "line" | "area" | "pie" | "Combo" | "Stacked";

async function mount(kind: ChartKind, overrides: Partial<CustomChartConfig> = {}) {
  const local = kind === "Combo" || kind === "Stacked";
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { hook, searchHook } = memoryLocation({ path: "/reports?year=2025" });
  render(<QueryClientProvider client={client}><Router hook={hook} searchHook={searchHook}>
    <CustomChartWidget config={{ ...config, chartType: local ? "bar" : kind, ...overrides }} />
  </Router></QueryClientProvider>);
  const chart = screen.getByRole("region", { name: config.name });
  const plot = () => chart.querySelector<HTMLElement>(".recharts-wrapper");
  await waitFor(() => expect(plot()).toBeInTheDocument());
  if (local) fireEvent.click(within(chart).getByRole("radio", { name: `Switch to ${kind} chart` }));
  expect(fetchReport).toHaveBeenCalledTimes(1);
  return { chart, plot: plot()! };
}

function hover(plot: HTMLElement, kind: ChartKind, point: number) {
  fireEvent.mouseLeave(plot);
  if (kind === "pie") {
    const sector = plot.querySelectorAll(".recharts-pie-sector")[point];
    if (!sector) throw new Error("Expected the requested pie sector");
    fireEvent.mouseEnter(sector);
  } else {
    const bounds = plot.querySelector("clipPath > rect");
    if (!bounds) throw new Error("Expected chart bounds");
    const left = Number(bounds.getAttribute("x"));
    const top = Number(bounds.getAttribute("y"));
    const width = Number(bounds.getAttribute("width"));
    const height = Number(bounds.getAttribute("height"));
    const fraction = point === 0 ? 0.25 : 0.75;
    const horizontal = kind === "horizontal_bar";
    fireEvent.mouseEnter(plot, { clientX: left + width * (horizontal ? 0.5 : fraction),
      clientY: top + height * (horizontal ? fraction : 0.5) });
  }
  const tooltip = plot.querySelector<HTMLElement>(".recharts-tooltip-wrapper");
  if (!tooltip) throw new Error("Expected chart tooltip");
  return within(tooltip);
}

it.each(["bar", "horizontal_bar", "line", "area", "pie", "Combo", "Stacked"] as const)(
  "shows each %s point's exact cents even with duplicate labels and equal plotted numbers", async kind => {
    expect(rows[0].primary).toBe(rows[1].primary);
    reply(rows, numericTotals, { points, totals: exactTotals });
    const { chart, plot } = await mount(kind);
    expect(chart).toHaveTextContent(/Average\s*K\s*90,071,992,547,409\.94/);

    const left = hover(plot, kind, 0);
    expect(left.getByText(firstText, { exact: false })).toBeVisible();
    expect(left.queryByText(secondText, { exact: false })).not.toBeInTheDocument();
    const right = hover(plot, kind, 1);
    expect(right.getByText(secondText, { exact: false })).toBeVisible();
    expect(right.queryByText(firstText, { exact: false })).not.toBeInTheDocument();
  },
);

it.each(["bar", "horizontal_bar", "line", "area", "pie", "Combo", "Stacked"] as const)(
  "keeps primary and expenses as distinct raw tag labels in the %s tooltip", async kind => {
    const tags = [
      { label: "primary", groupKey: "tag-primary", primary: 41.5 },
      { label: "expenses", groupKey: "tag-expenses", primary: 19.25 },
    ];
    reply(tags, { primary: 60.75 }, {
      points: [
        { label: "primary", groupKey: "tag-primary", primary: money("41.50") },
        { label: "expenses", groupKey: "tag-expenses", primary: money("19.25") },
      ],
      totals: { primary: money("60.75") },
    });
    const { plot } = await mount(kind, { groupBy: "tag", showAverage: false });

    const firstTag = hover(plot, kind, 0);
    expect(firstTag.getByText("primary", { exact: true })).toBeVisible();
    expect(firstTag.getByText("K 41.50", { exact: false })).toBeVisible();
    expect(firstTag.queryByText("expenses", { exact: true })).not.toBeInTheDocument();
    expect(firstTag.queryByText("K 19.25", { exact: false })).not.toBeInTheDocument();

    const secondTag = hover(plot, kind, 1);
    expect(secondTag.getByText("expenses", { exact: true })).toBeVisible();
    expect(secondTag.getByText("K 19.25", { exact: false })).toBeVisible();
    expect(secondTag.queryByText("primary", { exact: true })).not.toBeInTheDocument();
    expect(secondTag.queryByText("K 41.50", { exact: false })).not.toBeInTheDocument();
  },
);

it.each([["bar", "income"], ["line", "income"], ["Combo", "expenses"], ["Stacked", "expenses"]] as const)(
  "uses the primary and secondary series keys on the %s chart with secondary metric %s", async (kind, secondaryMetric) => {
    const data = [{ label: "Jan", primary: Number(first), secondary: Number(second) }];
    reply(data, { primary: Number(first), secondary: Number(second), average: Number(first) }, {
      points: [{ label: "Jan", primary: money(first), secondary: money(second) }],
      totals: { primary: money(first), secondary: money(second), average: money(first) },
    });
    const { plot } = await mount(kind, { groupBy: undefined, secondaryMetric });
    const tooltip = hover(plot, kind, 0);
    expect(tooltip.getByText(`expenses: ${firstText}`)).toBeVisible();
    expect(tooltip.getByText(`${secondaryMetric}: ${secondText}`)).toBeVisible();
  },
);

it("rejects reordered groups even when both labels and numeric projections are equal", async () => {
  reply(rows, numericTotals, { points: [...points].reverse(), totals: exactTotals });
  const { chart, plot } = await mount("bar");
  expect(chart).toHaveTextContent(/Average\s*K\s*90,071,992,547,409\.94/);
  const tooltip = hover(plot, "bar", 0);
  expect(tooltip.getByText(/Amount unavailable/)).toBeVisible();
  expect(tooltip.queryByText(/90,071,992,547,409/)).not.toBeInTheDocument();
});

it.each([
  { reason: "wrong currency", invalid: money(first, "USD") },
  { reason: "malformed amount", invalid: money("90,071,992,547,409.93") },
  { reason: "mismatched projection", invalid: money("15.25") },
])("withholds a $reason point and average without hiding the valid next point", async ({ invalid }) => {
  reply(rows, numericTotals, { points: [{ ...points[0], primary: invalid }, points[1]],
    totals: { ...exactTotals, average: invalid } });
  const { chart, plot } = await mount("bar");
  expect(within(chart).getByText("Average unavailable")).toBeVisible();
  expect(chart.querySelector(".recharts-reference-line")).not.toBeInTheDocument();
  expect(hover(plot, "bar", 0).getByText(/Amount unavailable/)).toBeVisible();
  expect(hover(plot, "bar", 1).getByText(secondText, { exact: false })).toBeVisible();
});

it("retains safe legacy amounts without displaying unsafe legacy cents", async () => {
  reply([{ label: "Jan", primary: 45.65 }, { label: "Feb", primary: Number(second) }],
    { primary: Number(second) + 45.65 });
  const { plot } = await mount("bar", { groupBy: undefined, showAverage: false });
  expect(hover(plot, "bar", 0).getByText("K 45.65", { exact: false })).toBeVisible();
  expect(hover(plot, "bar", 1).getByText(/Amount unavailable/)).toBeVisible();
});

it.each([first, second])("checks a recorded series point against the exact dated net worth (%s)", async point => {
  reply([{ label: "Jan", primary: Number(first) }], { primary: Number(first) }, {
    points: [{ label: "Jan", primary: money(point) }], totals: { primary: money(point) },
  }, { status: "recorded", asOf: "2025-01-31", value: money(first), change: null });
  const { chart, plot } = await mount("bar", { groupBy: undefined, primaryMetric: "netWorth", showAverage: false });
  expect(within(chart).getByText(firstText)).toBeVisible();

  const tooltip = hover(plot, "bar", 0);
  expect(tooltip.getByText(point === first ? firstText : "Amount unavailable", { exact: false })).toBeVisible();
  expect(tooltip.queryByText(secondText, { exact: false })).not.toBeInTheDocument();
});

it("keeps zero and signed savings rates as percentages", async () => {
  reply([{ label: "Jan", primary: 0 }, { label: "Feb", primary: -12.5 }], { primary: -6.25 });
  const { chart, plot } = await mount("line", { groupBy: undefined, primaryMetric: "savingsRate" });
  expect(chart).toHaveTextContent(/Overall savings rate\s*-6\.25%/);
  expect(hover(plot, "line", 0).getByText(/0%/)).toBeVisible();
  expect(hover(plot, "line", 1).getByText(/-12\.5%/)).toBeVisible();
});
