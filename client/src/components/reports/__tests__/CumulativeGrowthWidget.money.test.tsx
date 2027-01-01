/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
import CumulativeGrowthWidget from "../CumulativeGrowthWidget";

const mocks = vi.hoisted(() => ({ annual: vi.fn(), chartData: vi.fn() }));

vi.mock("@/hooks/use-reports", () => ({
  useCurrentYearRange: () => ({ year: 2026 }),
  useReportsAnnual: mocks.annual,
}));

// Supply the layout that jsdom cannot measure. The chart, hit testing, legend and tooltip still run.
vi.mock("recharts", async original => ({
  ...await original<typeof import("recharts")>(),
  ResponsiveContainer: ({ children }: {
    children: ReactElement<{ data?: unknown; width?: number; height?: number }>;
  }) => {
    mocks.chartData(children.props.data);
    return cloneElement(children, { width: 600, height: 340 });
  },
}));

const eur = (amount: string) => ({ amount, currency: "EUR" });
const zero = eur("0.00");
const largeBalance = "-9007199254740993.27";

type AnnualFixture = Pick<ReportsAnnualResponse, "baseCurrency" | "monthly" | "cumulativeSeries" | "elapsedMonths">;
type Monthly = ReportsAnnualResponse["monthly"][number];

function month(
  label: string, periodStart: string, income: string, expenses: string, netSavings: string,
): Monthly {
  return {
    month: label, periodStart, monthIndex: Number(periodStart.slice(5, 7)) - 1,
    income: eur(income), expenses: eur(expenses), savingsContributions: eur(netSavings),
    netSavings: eur(netSavings), savingsRate: 0, netSavingsRate: 0, debtPaid: zero, netWorthChange: zero,
  };
}

const report = {
  baseCurrency: "EUR",
  monthly: [
    month("Jun 2026", "2026-06-01", "0.00", "0.00", "0.00"),
    month("Mar 2026", "2026-03-01", "24.68", "12.34", "12.34"),
    month("Jul 2026", "2026-07-01", "0.00", "0.00", "0.00"),
    month("Jan 2026", "2026-01-01", "100.00", "112.34", "-12.34"),
    month("Apr 2026", "2026-04-01", "5.01", "0.00", "5.01"),
    month("Aug 2026", "2026-08-01", "0.00", "0.00", "0.00"),
  ],
  cumulativeSeries: [
    // CompositeReportRepository accumulates cashflow savings (income minus expenses) under this wire ID.
    { id: "SavingsContributions", data: [
      { x: "Apr 2026", y: eur("5.01") },
      { x: "Jul 2026", y: eur("5.01") },
      { x: "Jan 2026", y: eur("-12.34") },
      { x: "Jun 2026", y: eur("5.01") },
      { x: "Mar 2026", y: zero },
      { x: "Aug 2026", y: eur("5.01") },
    ] },
    { id: "NetWorth", data: [
      { x: "Jun 2026", y: eur("27.18oops") },
      { x: "Jul 2026", y: zero },
      { x: "Apr 2026", y: { amount: "31.41", currency: "ZMW" } },
      { x: "Jan 2026", y: eur(largeBalance) },
      { x: "Aug 2026", y: eur("0.004") },
    ] },
  ],
} satisfies AnnualFixture;

function fullYearReport(elapsedMonths: number): AnnualFixture {
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthly = monthNames.map((label, i) => {
    const income = i < elapsedMonths ? (i === 0 ? 25 : i === 3 ? 15 : 0) : 0;
    const expenses = i < elapsedMonths && i === 0 ? 25 : 0;
    return month(`${label} 2026`, `2026-${String(i + 1).padStart(2, "0")}-01`,
      income.toFixed(2), expenses.toFixed(2), (income - expenses).toFixed(2));
  });

  const flows = [
    ["Income", "income"], ["Expenses", "expenses"], ["SavingsContributions", "netSavings"], ["DebtPaid", "debtPaid"],
  ] as const;
  const cumulativeSeries: AnnualFixture["cumulativeSeries"] = flows.map(([id, field]) => {
    let total = 0;
    const data = monthly.map(row => {
      total += Number(row[field].amount);
      return { x: row.month, y: eur(total.toFixed(2)) };
    });
    return { id, data: data.reverse() };
  });
  cumulativeSeries.push({ id: "NetWorth", data: elapsedMonths >= 3 ? [
    { x: "Mar 2026", y: zero }, { x: "Jan 2026", y: eur("100.00") },
  ] : [] });
  return { baseCurrency: "EUR", elapsedMonths, monthly: monthly.reverse(), cumulativeSeries };
}

function showWidget(data: AnnualFixture, refetch = vi.fn()) {
  mocks.annual.mockReturnValue({ data, fetchStatus: "idle", isPending: false, isError: false, refetch });
  return render(<CumulativeGrowthWidget />);
}

function showChart(data: AnnualFixture = report) {
  const { container } = showWidget(data);
  const plot = container.querySelector<HTMLElement>(".recharts-wrapper");
  const legend = container.querySelector<HTMLElement>(".recharts-legend-wrapper");
  if (!plot || !legend) throw new Error("Expected cumulative growth chart and legend");
  const ticks = Array.from(plot.querySelectorAll(".recharts-xAxis .recharts-cartesian-axis-tick-value"));
  return { plot, legend, ticks };
}

function hoverTick({ plot, ticks }: ReturnType<typeof showChart>, period: string) {
  const index = ticks.findIndex(tick => tick.textContent === period);
  const tickX = ticks[index]?.getAttribute("x");
  if (tickX == null) throw new Error("Expected an x-axis tick for " + period);
  let clientX = Number(tickX);
  // Hover inside the plot at each endpoint, which can sit on the hit area's boundary.
  if (index === 0) clientX += 1;
  if (index === ticks.length - 1) clientX -= 1;
  fireEvent.mouseLeave(plot);
  fireEvent.mouseEnter(plot, { clientX, clientY: 100 });
  const tooltip = plot.querySelector<HTMLElement>(".recharts-tooltip-wrapper");
  if (!tooltip) throw new Error("Expected a tooltip for " + period);
  return within(tooltip);
}

function hoverMonth(chart: ReturnType<typeof showChart>, period: string) {
  const tooltip = hoverTick(chart, period);
  expect(tooltip.getByText(period, { exact: true })).toBeVisible();
  return tooltip;
}

afterEach(() => {
  cleanup();
  mocks.annual.mockReset();
  mocks.chartData.mockClear();
});

it("labels the legacy series Net Savings and shows exact EUR values for the hovered month", () => {
  const chart = showChart();
  expect(chart.ticks.map(tick => tick.textContent)).toEqual([
    "Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026", "May 2026", "Jun 2026", "Jul 2026", "Aug 2026",
  ]);
  const legend = within(chart.legend);
  expect(legend.getByText("Net Savings", { exact: true })).toBeVisible();
  expect(legend.getByText("Net Worth", { exact: true })).toBeVisible();
  expect(legend.queryByText(/contributions/i)).not.toBeInTheDocument();

  const january = hoverMonth(chart, "Jan 2026");
  expect(january.getByText("Net Savings: -€12.34", { exact: true })).toBeVisible();
  expect(january.getByText("Net Worth: -€9,007,199,254,740,993.27", { exact: true })).toBeVisible();
  expect(january.queryByText(/contributions/i)).not.toBeInTheDocument();

  const march = hoverMonth(chart, "Mar 2026");
  expect(march.getByText("Net Savings: €0.00", { exact: true })).toBeVisible();
  // March's monthly net savings are positive. The published series is cumulative.
  expect(march.queryByText(/12\.34/)).not.toBeInTheDocument();

  const july = hoverMonth(chart, "Jul 2026");
  expect(july.getByText("Net Savings: €5.01", { exact: true })).toBeVisible();
  expect(july.getByText("Net Worth: €0.00", { exact: true })).toBeVisible();
});

it("keeps calendar gaps and rejects wrong-currency, malformed and sub-cent amounts", () => {
  const chart = showChart();
  expect(mocks.chartData).toHaveBeenLastCalledWith([
    expect.objectContaining({ x: "2026-01-01", NetWorth: expect.any(Number) }),
    expect.objectContaining({ x: "2026-02-01", NetWorth: null, SavingsContributions: null }),
    expect.objectContaining({ x: "2026-03-01", NetWorth: null }),
    expect.objectContaining({ x: "2026-04-01", NetWorth: null }),
    expect.objectContaining({ x: "2026-05-01", NetWorth: null, SavingsContributions: null }),
    expect.objectContaining({ x: "2026-06-01", NetWorth: null }),
    expect.objectContaining({ x: "2026-07-01", NetWorth: 0 }),
    expect.objectContaining({ x: "2026-08-01", NetWorth: null }),
  ]);

  for (const [period, savings] of [
    ["Mar 2026", "€0.00"],
    ["Apr 2026", "€5.01"],
    ["Jun 2026", "€5.01"],
    ["Aug 2026", "€5.01"],
  ]) {
    const tooltip = hoverMonth(chart, period);
    expect(tooltip.getByText("Net Savings: " + savings, { exact: true })).toBeVisible();
    expect(tooltip.queryByText(/Net Worth:|31\.41|27\.18|0\.004/)).not.toBeInTheDocument();
    expect(tooltip.getAllByText(/€\d/)).toHaveLength(1);
  }
});

it("ends at the started month even though all 12 wire months have running totals", () => {
  const chart = showChart(fullYearReport(4));

  expect(chart.ticks.map(tick => tick.textContent)).toEqual(["Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026"]);
  expect(mocks.chartData).toHaveBeenLastCalledWith([
    { x: "2026-01-01", Income: 25, Expenses: 25, SavingsContributions: 0, DebtPaid: 0, NetWorth: 100 },
    { x: "2026-02-01", Income: 25, Expenses: 25, SavingsContributions: 0, DebtPaid: 0, NetWorth: null },
    { x: "2026-03-01", Income: 25, Expenses: 25, SavingsContributions: 0, DebtPaid: 0, NetWorth: 0 },
    { x: "2026-04-01", Income: 40, Expenses: 25, SavingsContributions: 15, DebtPaid: 0, NetWorth: null },
  ]);
  expect(hoverMonth(chart, "Mar 2026").getByText("Net Worth: €0.00", { exact: true })).toBeVisible();
  expect(hoverMonth(chart, "Apr 2026").getByText("Net Savings: €15.00", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("retains a hole between started dated points without extending it into future months", () => {
  const partial = fullYearReport(4);
  const chart = showChart({
    ...partial,
    monthly: partial.monthly.filter(row => row.periodStart !== "2026-02-01"),
    cumulativeSeries: partial.cumulativeSeries.map(series => ({
      ...series, data: series.data.filter(point => point.x !== "Feb 2026"),
    })),
  });
  expect(chart.ticks.map(tick => tick.textContent)).toEqual(["Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026"]);
  expect(mocks.chartData).toHaveBeenLastCalledWith(expect.arrayContaining([
    { x: "2026-02-01", Income: null, Expenses: null, SavingsContributions: null, DebtPaid: null, NetWorth: null },
  ]));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows an empty state for zero elapsed months even when the server sends 12 cumulative zeroes", () => {
  showWidget(fullYearReport(0));

  expect(screen.getByText(/No data for this year/)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(mocks.chartData).not.toHaveBeenCalled();
});

it.each([null, "4", -1, 1.5, 13])("withholds the chart for invalid elapsedMonths %s", elapsedMonths => {
  showWidget({ ...fullYearReport(4), elapsedMonths } as unknown as AnnualFixture);

  expect(within(screen.getByRole("alert")).getByText("Unable to load cumulative growth")).toBeVisible();
  expect(screen.queryByText(/No data for this year/)).not.toBeInTheDocument();
  expect(mocks.chartData).not.toHaveBeenCalled();
});

it("keeps a point with an ambiguous month start out of the January tooltip", () => {
  const chart = showChart({
    baseCurrency: "EUR",
    monthly: [
      month("Jan 2026", "2026-01-01", "0.00", "0.00", "0.00"),
      month("Feb 2026", "2026-01-01", "0.00", "0.00", "0.00"),
      month("Mar 2026", "2026-03-01", "0.00", "0.00", "0.00"),
    ],
    cumulativeSeries: [{ id: "NetWorth", data: [
      { x: "Feb 2026", y: eur("9417.36") },
      { x: "Mar 2026", y: eur("45.68") },
    ] }],
  });

  expect(mocks.chartData).toHaveBeenLastCalledWith(expect.arrayContaining([
    expect.objectContaining({ x: "2026-01-01", NetWorth: null }),
  ]));
  expect(hoverTick(chart, "Jan 2026").queryByText(/9,417\.36/)).not.toBeInTheDocument();
  expect(hoverMonth(chart, "Mar 2026").getByText("Net Worth: €45.68", { exact: true })).toBeVisible();
});

it("offers retry when all published points are invalid", () => {
  const refetch = vi.fn();
  showWidget({
    ...report,
    cumulativeSeries: [{ id: "NetWorth", data: [
      { x: "Apr 2026", y: { amount: "31.41", currency: "ZMW" } },
      { x: "Aug 2026", y: eur("0.004") },
    ] }],
  }, refetch);

  const alert = screen.getByRole("alert");
  expect(within(alert).getByText("Unable to load cumulative growth")).toBeVisible();
  expect(screen.queryByText(/No data for this year/)).not.toBeInTheDocument();
  expect(mocks.chartData).not.toHaveBeenCalled();
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(refetch).toHaveBeenCalledOnce();
});

it("shows the empty state when the report published no points", () => {
  showWidget({ ...report, cumulativeSeries: [{ id: "NetWorth", data: [] }] });
  expect(screen.getByText(/No data for this year/)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(mocks.chartData).not.toHaveBeenCalled();
});
