/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createContext, useContext, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { formatCurrency } from "@/lib/format";
import {
  DebtToIncomeComparisonWidget,
  IncomeVsExpensesComparisonWidget,
  IncomeVsSavedComparisonWidget,
  NetWorthTrendWidget,
} from "../AnnualDashboardComparisonWidgets";

type ChartMode = "bar" | "line" | "area";
type Row = { label: string } & Record<string, unknown>;
type ChartProps = { children?: ReactNode; data: Row[] };
type TooltipFormatter = (value: unknown, name: string, item: { dataKey: string; payload: Row }) => ReactNode;
const ChartRows = createContext<Row[]>([]);

const reports = vi.hoisted(() => ({
  annual: {} as unknown,
  netWorth: undefined as ReportsNetWorthResponse | undefined,
  netWorthFetchStatus: "idle" as "idle" | "paused" | "fetching",
  netWorthError: null as Error | null,
}));
const refetchNetWorth = vi.hoisted(() => vi.fn());
const drillDown = vi.hoisted(() => vi.fn());
const hovered = vi.hoisted((): { label: string; key: string } => ({ label: "", key: "" }));
const plots = vi.hoisted(() => ({
  bar: vi.fn<(rows: Row[]) => void>(),
  line: vi.fn<(rows: Row[]) => void>(),
  area: vi.fn<(rows: Row[]) => void>(),
}));

vi.mock("@/hooks/use-reports", () => ({
  useCurrentYearRange: () => ({ year: 2026, from: "2026-01-01", to: "2026-12-31" }),
  useReportsAnnual: () => ({ data: reports.annual, isLoading: false, error: null }),
  useReportsNetWorth: () => ({
    data: reports.netWorth, isLoading: false, error: reports.netWorthError, refetch: refetchNetWorth,
    isFetching: reports.netWorthFetchStatus === "fetching", fetchStatus: reports.netWorthFetchStatus,
  }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown }) }));
vi.mock("@/contexts/SettingsContext", () => ({ useFormatters: () => ({ formatCurrency }) }));

vi.mock("recharts", () => {
  const chart = (mode: ChartMode) => ({ children, data }: ChartProps) => {
    plots[mode](data);
    return (
      <div data-testid="comparison-plot" data-mode={mode}>
        <ChartRows.Provider value={data}>{children}</ChartRows.Provider>
      </div>
    );
  };
  // Record every mounted series, including empty keys and invisible strokes.
  const series = (mode: ChartMode) => ({ dataKey, connectNulls, onClick }: {
    dataKey?: string; connectNulls?: boolean; onClick?: (event: { payload: Row }) => void;
  }) => {
    const rows = useContext(ChartRows);
    return <span data-testid="comparison-series" data-mode={mode} data-series-key={dataKey} data-connect-nulls={String(connectNulls)}>
      {onClick && dataKey === "Income" && rows.map(row => (
        <button key={row.label} type="button" onClick={() => onClick({ payload: row })}>{row.label}</button>
      ))}
    </span>;
  };
  return {
    BarChart: chart("bar"), LineChart: chart("line"), AreaChart: chart("area"),
    Bar: series("bar"), Line: series("line"), Area: series("area"),
    XAxis: () => null, YAxis: () => null, CartesianGrid: () => null,
  };
});

vi.mock("@/components/ui/chart", () => ({
  ChartContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ChartTooltip: ({ content }: { content: ReactNode }) => hovered.label ? <>{content}</> : null,
  ChartTooltipContent: ({ formatter }: { formatter?: TooltipFormatter }) => {
    const row = useContext(ChartRows).find(point => point.label === hovered.label);
    return row && formatter ? (
      <output aria-label="Hovered chart value">
        {formatter(row[hovered.key], hovered.key, { dataKey: hovered.key, payload: row })}
      </output>
    ) : null;
  },
  ChartLegend: () => null,
  ChartLegendContent: () => null,
}));

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const TITLE_DTI = "DTI Trend";
const DTI = "DTI (%)";
const LIMIT = "Healthy Limit (36%)";
const NET_WORTH = "Net Worth";
const NET_WORTH_TREND = "Net Worth Trend";
const YEAR_RANGE = { from: "2026-01-01", to: "2026-12-31", interval: "month" } as const;

function snapshots(
  latestAmounts = { netWorth: zmw("825.25"), assets: zmw("1000.00"), liabilities: zmw("174.75") },
): ReportsNetWorthResponse {
  const latest = { date: "2026-03-31", ...latestAmounts };
  return {
    range: { ...YEAR_RANGE, baseCurrency: "ZMW" },
    historyCoverage: "snapshots",
    latest,
    series: [
      { id: "Assets", data: [
        { x: "2026-01-31", y: zmw("0.00") },
        { x: "2026-02-28", y: zmw("1250.50") },
        { x: latest.date, y: latest.assets },
      ] },
      { id: NET_WORTH, data: [
        { x: "2026-01-31", y: zmw("-1250.50") },
        { x: "2026-02-28", y: zmw("0.00") },
        { x: latest.date, y: latest.netWorth },
      ] },
      { id: "Liabilities", data: [
        { x: "2026-01-31", y: zmw("1250.50") },
        { x: "2026-02-28", y: zmw("1250.50") },
        { x: latest.date, y: latest.liabilities },
      ] },
    ],
  };
}

function currentOnlyNetWorth(
  latest: ReportsNetWorthResponse["latest"],
  coverage: Pick<ReportsNetWorthResponse, "incomplete" | "omittedValuations"> = {},
): ReportsNetWorthResponse {
  return {
    ...coverage,
    range: { ...YEAR_RANGE, baseCurrency: latest.netWorth.currency },
    historyCoverage: "current_only",
    latest,
    series: [{ id: NET_WORTH, data: [{ x: latest.date, y: latest.netWorth }] }],
  };
}

function inspectPlot(mode: ChartMode, expectedKeys: string[]) {
  const chart = screen.getByTestId("comparison-plot");
  expect(chart).toHaveAttribute("data-mode", mode);
  const registered = within(chart).getAllByTestId("comparison-series");
  expect(registered.map(series => [
    series.getAttribute("data-mode"), series.getAttribute("data-series-key"),
  ])).toEqual(expectedKeys.map(key => [mode, key]));
  const rows = plots[mode].mock.lastCall?.[0];
  if (!rows) throw new Error("The chart did not receive plot data");
  return { rows, registered };
}

async function selectChart(user: ReturnType<typeof userEvent.setup>, region: HTMLElement, label: string) {
  await user.click(within(region).getByRole("button", { name: "Widget options" }));
  await user.click(await screen.findByRole("menuitem", { name: label }));
}

beforeEach(() => {
  Object.values(plots).forEach(plot => plot.mockClear());
  drillDown.mockReset();
  reports.annual = {};
  reports.netWorth = undefined;
  reports.netWorthFetchStatus = "idle";
  reports.netWorthError = null;
  refetchNetWorth.mockReset();
  hovered.label = "";
  hovered.key = "";
});
afterEach(cleanup);

function comparisonMonth(month: number, label: string, income = "0.00", expenses = "0.00", netSavings = "0.00", debtPaid = "0.00") {
  return { month: label, periodStart: `2026-${String(month).padStart(2, "0")}-01`, income: zmw(income),
    expenses: zmw(expenses), netSavings: zmw(netSavings), debtPaid: zmw(debtPaid) };
}

const startedComparison = [
  comparisonMonth(1, "January", "100.00", "39.51", "60.49", "25.50"),
  comparisonMonth(2, "February"),
  comparisonMonth(3, "March", "200.00", "202.21", "-2.21"),
  comparisonMonth(4, "April partial", "5.25", "1.14", "4.11"),
];
const futureComparison = Array.from({ length: 8 }, (_, index) => comparisonMonth(index + 5, `Future ${index + 5}`));

it("compares only started flow in each quarter and retains the clicked quarter's drill-down", async () => {
  reports.annual = { baseCurrency: "ZMW", elapsedMonths: 4, monthly: [...startedComparison, ...futureComparison].reverse() };
  render(<IncomeVsExpensesComparisonWidget aggregation="quarterly" />);

  const { rows } = inspectPlot("bar", ["Income", "Expenses"]);
  expect(rows.map(row => [row.label, row.primaryMoney, row.secondaryMoney])).toEqual([
    ["Q1", zmw("300.00"), zmw("241.72")], ["Q2", zmw("5.25"), zmw("1.14")],
  ]);
  await userEvent.setup().click(screen.getByRole("button", { name: "Q2" }));
  expect(drillDown).toHaveBeenCalledExactlyOnceWith({ from: "2026-04-01", to: "2026-06-30" });
});

const januaryFlow = comparisonMonth(1, "January", "100.00", "0.00");
const februaryFlow = comparisonMonth(2, "February", "20.00", "-5.25");
const euroIncome = { ...februaryFlow, income: { amount: "20.00", currency: "EUR" } };
const startedFlowBasis = { baseCurrency: "ZMW", elapsedMonths: 2 };

it.each([
  { defect: "mixed currencies", basis: startedFlowBasis, february: euroIncome },
  { defect: "mixed legacy currencies", basis: {}, february: euroIncome },
  { defect: "uniform amounts outside the report currency", basis: { ...startedFlowBasis, baseCurrency: "EUR" }, february: februaryFlow },
  { defect: "missing base currency on a dated response", basis: { elapsedMonths: 2 }, february: februaryFlow },
  { defect: "missing expenses", basis: startedFlowBasis, february: { ...februaryFlow, expenses: undefined } },
  { defect: "sub-cent expenses", basis: startedFlowBasis, february: { ...februaryFlow, expenses: zmw("0.001") } },
  { defect: "malformed income amount", basis: startedFlowBasis, february: { ...februaryFlow, income: zmw("20abc") } },
  { defect: "malformed income currency", basis: startedFlowBasis, february: { ...februaryFlow, income: { amount: "20.00", currency: "zmw" } } },
])("withholds quarterly income and expenses for $defect", ({ basis, february }) => {
  reports.annual = { ...basis, monthly: [januaryFlow, february] };
  render(<IncomeVsExpensesComparisonWidget aggregation="quarterly" />);

  expect(screen.getByText("Monthly data unavailable for this period.")).toBeVisible();
  expect(screen.queryByTestId("comparison-plot")).not.toBeInTheDocument();
});

it.each([
  { state: "uniform legacy amounts", basis: {}, future: [] },
  { state: "invalid amounts in an unstarted month", basis: startedFlowBasis, future: [
    { ...comparisonMonth(3, "March"), income: { amount: "20.00", currency: "EUR" }, expenses: zmw("0.001") },
  ] },
])("keeps the signed and zero inputs when summing $state", ({ basis, future }) => {
  reports.annual = { ...basis, monthly: [...future, februaryFlow, januaryFlow] };
  render(<IncomeVsExpensesComparisonWidget aggregation="quarterly" />);

  const { rows } = inspectPlot("bar", ["Income", "Expenses"]);
  expect(rows.map(row => [row.label, row.Income, row.Expenses, row.primaryMoney, row.secondaryMoney])).toEqual([
    ["Q1", 120, -5.25, zmw("120.00"), zmw("-5.25")],
  ]);
});

it("keeps started zero and signed net savings in calendar order while dropping unstarted rows", () => {
  reports.annual = { baseCurrency: "ZMW", elapsedMonths: 4, monthly: [...startedComparison, ...futureComparison].reverse() };
  render(<IncomeVsSavedComparisonWidget />);

  const { rows } = inspectPlot("bar", ["Income", "Net Savings"]);
  expect(rows.map(row => [row.label, row.Income, row["Net Savings"], row.secondaryMoney])).toEqual([
    ["January", 100, 60.49, zmw("60.49")], ["February", 0, 0, zmw("0.00")],
    ["March", 200, -2.21, zmw("-2.21")], ["April partial", 5.25, 4.11, zmw("4.11")],
  ]);
});

it("limits DTI and its reference to the started months, including an observed zero and a gap", () => {
  reports.annual = { baseCurrency: "ZMW", elapsedMonths: 4, monthly: [...startedComparison, ...futureComparison].reverse() };
  render(<DebtToIncomeComparisonWidget />);

  const { rows } = inspectPlot("line", [DTI, LIMIT]);
  expect(rows.map(row => [row.label, row[DTI], row[LIMIT]])).toEqual([
    ["January", 25.5, 36], ["February", null, 36], ["March", 0, 36], ["April partial", 0, 36],
  ]);
  expect(screen.getByText("Unavailable periods: February.")).toBeVisible();
});

it("keeps a completed year's December ratio and reference", () => {
  const december = comparisonMonth(12, "December", "100.00", "3.00", "97.00", "20.00");
  reports.annual = { baseCurrency: "ZMW", elapsedMonths: 12,
    monthly: [...startedComparison, ...futureComparison.slice(0, 7), december].reverse() };
  render(<DebtToIncomeComparisonWidget />);

  const { rows } = inspectPlot("line", [DTI, LIMIT]);
  expect(rows).toHaveLength(12);
  expect(rows.at(-1)).toMatchObject({ label: "December", [DTI]: 20, [LIMIT]: 36 });
});

it.each([
  { state: "a missing started row", monthly: [startedComparison[0], ...startedComparison.slice(2)], elapsedMonths: 4 },
  { state: "a conflicting started row", monthly: [...startedComparison, comparisonMonth(2, "Duplicate")], elapsedMonths: 4 },
  { state: "an invalid start date", monthly: [...startedComparison.slice(0, 3), { ...startedComparison[3], periodStart: "2026-04-15" }], elapsedMonths: 4 },
  { state: "an invalid cutoff", monthly: startedComparison, elapsedMonths: "4" },
  { state: "no started months", monthly: startedComparison, elapsedMonths: 0 },
])("draws no comparison series or reference for $state", ({ monthly, elapsedMonths }) => {
  reports.annual = { baseCurrency: "ZMW", elapsedMonths, monthly: [...monthly, ...futureComparison] };
  render(<><IncomeVsExpensesComparisonWidget aggregation="quarterly" />
    <IncomeVsSavedComparisonWidget /><DebtToIncomeComparisonWidget /></>);

  const message = elapsedMonths === 0 ? /No data for the selected period/ : "Monthly data unavailable for this period.";
  expect(screen.getAllByText(message)).toHaveLength(3);
  expect(screen.queryByTestId("comparison-plot")).not.toBeInTheDocument();
});

describe("Annual dashboard comparison chart availability", () => {
  it("compares income with exact signed net savings and keeps unavailable months as gaps", () => {
    const exactNet = zmw("-9007199254740993.27");
    const cases = [
      ["Jan 2026", exactNet, Number(exactNet.amount), "-K9,007,199,254,740,993.27"],
      ["Feb 2026", zmw("0.00"), 0, "K0.00"],
      ["Mar 2026", undefined, null, "Unavailable"],
      ["Apr 2026", { amount: "12.00", currency: "EUR" }, null, "Unavailable"],
      ["May 2026", zmw("missing"), null, "Unavailable"],
    ] as const;
    reports.annual = {
      baseCurrency: "ZMW",
      monthly: cases.map(([month, netSavings]) => ({
        month, income: zmw("1200.25"), netSavings, savingsContributions: zmw("30.00"),
      })),
    };
    const view = render(<IncomeVsSavedComparisonWidget />);
    expect(screen.getByRole("region", { name: "Income vs Net Savings" })).toBeVisible();

    const { rows } = inspectPlot("bar", ["Income", "Net Savings"]);
    expect(rows.map(row => [row.label, row.Income, row["Net Savings"], row.secondaryMoney])).toEqual(
      cases.map(([label, amount, coordinate]) => [label, 1200.25, coordinate, coordinate === null ? undefined : amount]),
    );
    hovered.key = "Net Savings";
    for (const [label, , , shown] of cases) {
      hovered.label = label;
      view.rerender(<IncomeVsSavedComparisonWidget />);
      expect(screen.getByLabelText("Hovered chart value")).toHaveTextContent(`Net Savings: ${shown}`);
    }
  });

  it.each([
    ["income", "Income", "Net Savings"],
    ["netSavings", "Net Savings", "Income"],
  ] as const)("withholds sub-cent %s and keeps the other series available", (field, invalidSeries, validSeries) => {
    const confirmed = zmw("48.25");
    reports.annual = {
      baseCurrency: "ZMW",
      monthly: [{
        month: "Jan 2026", income: confirmed, netSavings: confirmed, savingsContributions: zmw("30.00"),
        [field]: zmw("0.001"),
      }],
    };
    hovered.label = "Jan 2026";
    hovered.key = invalidSeries;
    const view = render(<IncomeVsSavedComparisonWidget />);

    const { rows } = inspectPlot("bar", ["Income", "Net Savings"]);
    expect(rows).toEqual([{
      label: "Jan 2026", [invalidSeries]: null, [validSeries]: 48.25,
      primaryMoney: field === "income" ? undefined : confirmed,
      secondaryMoney: field === "netSavings" ? undefined : confirmed,
      primaryPercent: undefined,
    }]);
    expect(screen.getByLabelText("Hovered chart value")).toHaveTextContent(`${invalidSeries}: Unavailable`);

    hovered.key = validSeries;
    view.rerender(<IncomeVsSavedComparisonWidget />);
    expect(screen.getByLabelText("Hovered chart value")).toHaveTextContent(`${validSeries}: K48.25`);
  });

  it("plots gaps for nonpositive income and unequal currencies, and keeps measured DTI and its 36% limit", async () => {
    reports.annual = {
      baseCurrency: "ZMW",
      monthly: [
        { month: "Jan 2026", periodStart: "2026-01-01", income: zmw("0.00"), debtPaid: zmw("125.00") },
        { month: "Feb 2026", periodStart: "2026-02-01", income: zmw("0.00"), debtPaid: zmw("0.00") },
        { month: "Mar 2026", periodStart: "2026-03-01", income: zmw("-50.00"), debtPaid: zmw("10.00") },
        { month: "Apr 2026", periodStart: "2026-04-01", income: zmw("1000.00"), debtPaid: zmw("0.00") },
        { month: "May 2026", periodStart: "2026-05-01", income: zmw("1000.00"), debtPaid: zmw("255.00") },
        { month: "Jun 2026", periodStart: "2026-06-01", income: zmw("1000.00"), debtPaid: { amount: "255.00", currency: "USD" } },
      ],
    };
    const user = userEvent.setup();
    render(<DebtToIncomeComparisonWidget />);
    const region = screen.getByRole("region", { name: TITLE_DTI });
    for (const [mode, control] of [["line", null], ["area", "Area Chart"], ["bar", "Bar Chart"]] as const) {
      if (control) await selectChart(user, region, control);
      const { rows, registered } = inspectPlot(mode, [DTI, LIMIT]);
      expect(rows.map(row => [row.label, row[DTI], row[LIMIT]])).toEqual([
        ["Jan 2026", null, 36],
        ["Feb 2026", null, 36],
        ["Mar 2026", null, 36],
        ["Apr 2026", 0, 36],
        ["May 2026", 25.5, 36],
        ["Jun 2026", null, 36],
      ]);
      if (mode !== "bar") expect(registered[0]).toHaveAttribute("data-connect-nulls", "false");
      expect(within(region).getByText("Unavailable periods: Jan 2026, Feb 2026, Mar 2026, Jun 2026.")).toBeVisible();
    }
  });

  it("shows unavailable months and the reference even when no DTI ratio can be measured", () => {
    reports.annual = {
      monthly: [
        { month: "Jan 2026", periodStart: "2026-01-01", income: zmw("0.00"), debtPaid: zmw("40.00") },
        { month: "Feb 2026", periodStart: "2026-02-01", income: zmw("0.00"), debtPaid: zmw("0.00") },
      ],
    };
    render(<DebtToIncomeComparisonWidget />);
    const { rows } = inspectPlot("line", [DTI, LIMIT]);
    expect(rows.map(row => [row.label, row[DTI], row[LIMIT]])).toEqual([
      ["Jan 2026", null, 36],
      ["Feb 2026", null, 36],
    ]);
    expect(within(screen.getByRole("region", { name: TITLE_DTI })).getByText(
      "Unavailable periods: Jan 2026, Feb 2026.",
    )).toBeVisible();
  });

  it("rounds a DTI tie to one decimal in the tooltip while preserving chart geometry", () => {
    reports.annual = {
      baseCurrency: "ZMW",
      monthly: [{ month: "Jan 2026", periodStart: "2026-01-01", income: zmw("1000.00"), debtPaid: zmw("254.50") }],
    };
    hovered.label = "Jan 2026";
    hovered.key = DTI;
    render(<DebtToIncomeComparisonWidget />);
    const { rows } = inspectPlot("line", [DTI, LIMIT]);
    expect(rows.map(row => [row.label, row[DTI], row[LIMIT]])).toEqual([["Jan 2026", 25.45, 36]]);
    expect(screen.getByLabelText("Hovered chart value").textContent).toBe("DTI (%): 25.5%");
  });

  it("registers the named Net Worth series in every chart mode even when Assets comes first", async () => {
    reports.netWorth = snapshots();
    const user = userEvent.setup();
    render(<NetWorthTrendWidget />);
    const region = screen.getByRole("region", { name: NET_WORTH_TREND });
    for (const [mode, control] of [["area", null], ["bar", "Bar Chart"], ["line", "Line Chart"]] as const) {
      if (control) await selectChart(user, region, control);
      const { rows } = inspectPlot(mode, [NET_WORTH]);
      expect(rows.map(row => [row.label, row[NET_WORTH], row.primaryMoney])).toEqual([
        ["2026-01-31", -1250.5, zmw("-1250.50")],
        ["2026-02-28", 0, zmw("0.00")],
        ["2026-03-31", 825.25, zmw("825.25")],
      ]);
      for (const row of rows) expect(Object.hasOwn(row, "")).toBe(false);
    }
  });

  it("shows a partial current valuation with named omissions and no trend", () => {
    const date = "2026-11-27";
    reports.netWorth = currentOnlyNetWorth({
      date, netWorth: zmw("750.25"), assets: zmw("1000.25"), liabilities: zmw("250.00"),
    }, { incomplete: true, omittedValuations: ["holdings", "bonds"] });
    render(<NetWorthTrendWidget />);

    const region = within(screen.getByRole("region", { name: NET_WORTH_TREND }));
    const asOf = region.getByText(date);
    expect(asOf).toHaveAttribute("datetime", date);
    expect(asOf.parentElement).toHaveTextContent("Current valuation only (partial) as of");
    expect(region.getByText(formatCurrency("750.25", "ZMW"))).toBeVisible();
    expect(region.getByRole("status")).toHaveTextContent(
      "Some investment holdings and bonds have no current value, so this total leaves them out.",
    );
    expect(region.getByText(/No snapshots are available for this view/)).toBeVisible();
    expect(region.queryByTestId("comparison-plot")).not.toBeInTheDocument();
  });

  it("shows the exact current valuation and date after an older requested year without charting it as history", () => {
    const date = "2027-02-14";
    const amount = { amount: "9007199254740993.27", currency: "EUR" };
    reports.netWorth = currentOnlyNetWorth({
      date, netWorth: amount, assets: amount, liabilities: { amount: "0.00", currency: "EUR" },
    }, { incomplete: false });
    render(<NetWorthTrendWidget />);

    const region = within(screen.getByRole("region", { name: NET_WORTH_TREND }));
    const asOf = region.getByText(date);
    expect(asOf).toHaveAttribute("datetime", date);
    expect(asOf.parentElement).toHaveTextContent("Current valuation only as of");
    expect(region.getByText("€9,007,199,254,740,993.27")).toBeVisible();
    expect(region.getByText(/No snapshots are available for this view/)).toBeVisible();
    expect(region.getByText(/outside the selected period/)).toBeVisible();
    expect(region.queryByText(/leaves them out/)).not.toBeInTheDocument();
    expect(region.queryByTestId("comparison-plot")).not.toBeInTheDocument();
  });

  it.each(["requested range", "snapshot currency"] as const)("withholds an invalid %s and restores the selected Line mode after Retry", async badField => {
    const confirmed = snapshots();
    reports.netWorth = confirmed;
    hovered.label = confirmed.latest.date;
    hovered.key = NET_WORTH;
    const user = userEvent.setup();
    const page = render(<NetWorthTrendWidget />);
    await selectChart(user, screen.getByRole("region", { name: NET_WORTH_TREND }), "Line Chart");
    inspectPlot("line", [NET_WORTH]);
    expect(screen.getByLabelText("Hovered chart value").textContent).toBe(
      "Net Worth: " + formatCurrency("825.25", "ZMW"),
    );

    const priorYear = (date: string) => date.replace(/^2026/, "2025");
    reports.netWorth = badField === "requested range" ? {
      ...confirmed,
      range: { ...confirmed.range, from: "2025-01-01", to: "2025-12-31" },
      latest: { ...confirmed.latest, date: priorYear(confirmed.latest.date) },
      series: confirmed.series.map(series => ({
        ...series, data: series.data.map(point => ({ ...point, x: priorYear(point.x) })),
      })),
    } : {
      ...confirmed,
      series: confirmed.series.map(series => series.id === NET_WORTH ? {
        ...series, data: series.data.map(point => ({ ...point, y: { ...point.y, currency: "EUR" } })),
      } : series),
    };
    page.rerender(<NetWorthTrendWidget />);
    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent("Unable to load net worth");
    expect(error).toHaveTextContent("Net worth data is unavailable for this period.");
    expect(screen.queryByTestId("comparison-plot")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Hovered chart value")).not.toBeInTheDocument();

    const recovered = snapshots({ netWorth: zmw("995.00"), assets: zmw("1000.00"), liabilities: zmw("5.00") });
    const retry = Promise.withResolvers<{ data: ReportsNetWorthResponse }>();
    refetchNetWorth.mockReturnValueOnce(retry.promise);
    await user.click(within(error).getByRole("button", { name: "Try again" }));
    expect(refetchNetWorth).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false });
    reports.netWorthFetchStatus = "fetching";
    page.rerender(<NetWorthTrendWidget />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading net worth…");
    expect(screen.queryByTestId("comparison-plot")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Hovered chart value")).not.toBeInTheDocument();

    reports.netWorth = recovered;
    reports.netWorthFetchStatus = "idle";
    retry.resolve({ data: recovered });
    page.rerender(<NetWorthTrendWidget />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const { rows } = inspectPlot("line", [NET_WORTH]);
    expect(rows.at(-1)?.[NET_WORTH]).toBe(995);
    expect(screen.getByLabelText("Hovered chart value").textContent).toBe(
      "Net Worth: " + formatCurrency("995.00", "ZMW"),
    );
  });

  it("keeps the selected Line mode when a successful refresh replaces its snapshots", async () => {
    const previous = snapshots();
    reports.netWorth = previous;
    hovered.label = previous.latest.date;
    hovered.key = NET_WORTH;
    const user = userEvent.setup();
    const page = render(<NetWorthTrendWidget />);
    await selectChart(user, screen.getByRole("region", { name: NET_WORTH_TREND }), "Line Chart");
    expect(inspectPlot("line", [NET_WORTH]).rows.at(-1)?.[NET_WORTH]).toBe(825.25);

    reports.netWorthFetchStatus = "fetching";
    page.rerender(<NetWorthTrendWidget />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading net worth…");
    expect(screen.queryByTestId("comparison-plot")).not.toBeInTheDocument();
    expect(screen.queryByText(formatCurrency("825.25", "ZMW"), { exact: false })).not.toBeInTheDocument();

    reports.netWorth = snapshots({ netWorth: zmw("995.00"), assets: zmw("1000.00"), liabilities: zmw("5.00") });
    reports.netWorthFetchStatus = "idle";
    page.rerender(<NetWorthTrendWidget />);
    expect(inspectPlot("line", [NET_WORTH]).rows.at(-1)?.[NET_WORTH]).toBe(995);
    expect(screen.getByLabelText("Hovered chart value").textContent).toBe(
      "Net Worth: " + formatCurrency("995.00", "ZMW"),
    );
  });

  it.each(["offline pause", "report error"] as const)("withholds retained net worth during a %s", async state => {
    const retained = snapshots();
    reports.netWorth = retained;
    hovered.label = retained.latest.date;
    hovered.key = NET_WORTH;
    const user = userEvent.setup();
    const page = render(<NetWorthTrendWidget />);
    expect(screen.getByLabelText("Hovered chart value")).toHaveTextContent(formatCurrency("825.25", "ZMW"));

    if (state === "offline pause") reports.netWorthFetchStatus = "paused";
    else reports.netWorthError = new Error("The net worth query failed with retained data");
    page.rerender(<NetWorthTrendWidget />);
    expect(screen.queryByTestId("comparison-plot")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Hovered chart value")).not.toBeInTheDocument();

    if (state === "offline pause") {
      expect(screen.getByRole("status")).toHaveTextContent("Connect to load net worth.");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(refetchNetWorth).not.toHaveBeenCalled();
    } else {
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("Net worth data is unavailable for this period.");
      refetchNetWorth.mockResolvedValueOnce({ data: retained });
      await user.click(within(alert).getByRole("button", { name: "Try again" }));
      expect(refetchNetWorth).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false });
    }
  });

  it("keeps both Income and Expenses when switching chart modes", async () => {
    reports.annual = {
      monthly: [{ month: "Jan 2026", periodStart: "2026-01-01", income: zmw("1200.25"), expenses: zmw("-325.50") }],
    };
    const user = userEvent.setup();
    render(<IncomeVsExpensesComparisonWidget aggregation="monthly" />);
    const region = screen.getByRole("region", { name: "Income vs Expenses (Monthly)" });
    for (const [mode, control] of [["bar", null], ["line", "Line Chart"], ["area", "Area Chart"]] as const) {
      if (control) await selectChart(user, region, control);
      const { rows } = inspectPlot(mode, ["Income", "Expenses"]);
      expect(rows.map(row => [row.label, row.Income, row.Expenses, row.primaryMoney, row.secondaryMoney])).toEqual([
        ["Jan 2026", 1200.25, -325.5, zmw("1200.25"), zmw("-325.50")],
      ]);
    }
  });
});
