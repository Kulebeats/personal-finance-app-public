/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse, ReportsDebtResponse } from "@shared/reports";
import { SettingsProvider, useSettings } from "@/contexts/SettingsContext";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import {
  DebtPerMonthWidget, ExpensesPerMonthWidget, IncomePerMonthWidget, SavingsPerMonthWidget,
} from "../AnnualDashboardMonthlyWidgets";
import { TrendingWidget } from "../TrendingWidget";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("wouter", async original => ({
  ...await original<typeof import("wouter")>(),
  useSearch: () => "year=2026",
  useLocation: () => ["/reports", navigate],
}));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(),
  USE_MOCK_DATA: false,
}));

vi.mock("recharts", async original => {
  const actual = await original<typeof import("recharts")>();
  const { Children, cloneElement, createContext, isValidElement, useContext, useState } = await import("react");
  type Row = Record<string, unknown>;
  type DataKey = string | ((row: Row) => unknown);
  type PlotProps = {
    dataKey: DataKey; name?: string; tickFormatter?: (value: string, index: number) => string;
    onClick?: (event: { payload: Row }, index: number) => void;
  };
  type Point = { dataKey: DataKey; name: string; value: number | null; payload: Row };
  type Hover = { label: string; point: Point };
  const Hovered = createContext<Hover | undefined>(undefined);
  const XAxis = () => null;
  const Bar = () => null;
  const read = (row: Row, key: DataKey) => typeof key === "function" ? key(row) : row[key];

  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
    BarChart: ({ data, children }: { data: Row[]; children: ReactNode }) => {
      const [hover, setHover] = useState<Hover>();
      const nodes = Children.toArray(children).filter(isValidElement<PlotProps>);
      const axis = nodes.find(node => node.type === XAxis)?.props;
      const bar = nodes.find(node => node.type === Bar)?.props;
      if (!axis || !bar) throw new Error("Expected the chart to declare its category axis and bar series");
      return <Hovered.Provider value={hover}>
        {data.map((row, index) => {
          const label = String(read(row, axis.dataKey));
          const value = read(row, bar.dataKey);
          if (value != null && typeof value !== "number") throw new Error("Expected numeric bar geometry");
          const point = { dataKey: bar.dataKey, name: bar.name ?? String(bar.dataKey), value: value ?? null, payload: row };
          return <button type="button" key={label} data-coordinate={point.value ?? "absent"}
            onMouseEnter={() => setHover({ label, point })}
            onClick={() => bar.onClick?.({ payload: row }, index)}>
            {axis.tickFormatter?.(label, index) ?? label}
          </button>;
        })}
        {children}
      </Hovered.Provider>;
    },
    Bar, XAxis, Cell: () => null, YAxis: () => null, CartesianGrid: () => null,
    Tooltip: ({ content, filterNull = true }: {
      content: ReactElement<{ active: boolean; label: string; payload: Point[] }>; filterNull?: boolean;
    }) => {
      const hover = useContext(Hovered);
      if (!hover || (filterNull && hover.point.value === null)) return null;
      return <div role="tooltip">{cloneElement(content, { active: true, label: hover.label, payload: [hover.point] })}</div>;
    },
    ReferenceLine: ({ y, label }: { y: unknown; label?: { value?: ReactNode } }) => {
      if (typeof y !== "number" || !Number.isFinite(y)) throw new Error("Expected finite numeric reference geometry");
      return <span data-testid="trend-average" data-coordinate={y}>{label?.value}</span>;
    },
  };
});

const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const zero = money("0.00");
const totals: ReportsAnnualResponse["totals"] = {
  income: money("90071992547409.91"), expenses: money("81111111111111.91"),
  savingsContributions: money("35.01"), debtPaid: zero, netWorth: zero,
  netSavings: money("90071992547405.93"), savingsRate: 100, netSavingsRate: 10,
  totalNetWorthChange: zero, avgMonthlyNetWorthChange: zero,
};
const february: ReportsAnnualResponse["monthly"][number] = {
  month: "Feb 2026", periodStart: "2026-02-01", monthIndex: 1,
  income: totals.income, expenses: totals.expenses, savingsContributions: totals.savingsContributions,
  debtPaid: zero, netSavings: totals.netSavings, savingsRate: 100, netSavingsRate: 10, netWorthChange: zero,
};
const january: typeof february = {
  ...february, month: "Jan 2026", periodStart: "2026-01-01", monthIndex: 0,
  income: zero, expenses: zero, savingsContributions: money("14.50"), netSavings: zero, savingsRate: 0, netSavingsRate: 0,
};
const annual: ReportsAnnualResponse = {
  year: 2026, baseCurrency: "ZMW", monthsInRange: 4, totals, monthly: [february, january], cumulativeSeries: [],
  breakdown: { income: [], expenses: [], savingsContributions: [] },
};
const debt: ReportsDebtResponse = {
  range: { from: "2026-01-01", to: "2026-12-31", currency: "EUR" },
  totalDebt: money("77333333333333.91", "EUR"), debtByType: [], topDebtAccounts: [],
  paymentTrend: [
    { period: "Feb 2026", amount: money("77333333333333.91", "EUR") },
    { period: "Jan 2026", amount: money("0.00", "EUR") },
  ],
};

let client: QueryClient | undefined;
const originalTheme = document.documentElement.className;
afterEach(() => {
  cleanup();
  client?.clear();
  navigate.mockReset();
  setCalendarTimeZone(null);
  document.documentElement.className = originalTheme;
  vi.unstubAllGlobals();
});

function Viewer({ children }: { children: ReactNode }) {
  const settings = useSettings();
  if (settings.isLoading) return null;
  return <div data-testid="monthly-viewer" data-currency={settings.currency}>{children}</div>;
}

async function mount(children: ReactNode, reports: { annual?: unknown; debt?: unknown } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: { settings: {
        userId: "monthly-viewer", currency: "USD", numberFormat: "US", timezone: "Africa/Lusaka", theme: "light",
      } } });
    }
    if (url.pathname === "/api/reports/annual") {
      expect(Object.fromEntries(url.searchParams)).toEqual({ year: "2026", timezone: "Africa/Lusaka" });
      return Response.json({ success: true, data: reports.annual ?? annual });
    }
    if (url.pathname === "/api/reports/debt") {
      expect(Object.fromEntries(url.searchParams)).toEqual({ from: "2026-01-01", to: "2026-12-31", timezone: "Africa/Lusaka" });
      return Response.json({ success: true, data: reports.debt ?? debt });
    }
    throw new Error(`Unexpected read of ${url.href}`);
  }));
  render(<QueryClientProvider client={queryClient}><SettingsProvider><Viewer>{children}</Viewer></SettingsProvider></QueryClientProvider>);
  expect(await screen.findByTestId("monthly-viewer")).toHaveAttribute("data-currency", "USD");
}

function hover(bar: HTMLElement) {
  fireEvent.mouseEnter(bar);
  const chart = bar.closest<HTMLElement>('[role="region"]');
  if (!chart) throw new Error("Expected the bar to be inside a chart region");
  return within(within(chart).getByRole("tooltip"));
}

it.each([
  ["Income per Month", IncomePerMonthWidget, "K90,071,992,547,409.91", "K45,035,996,273,704.96", "&type=income"],
  ["Expenses per Month", ExpensesPerMonthWidget, "K81,111,111,111,111.91", "K40,555,555,555,555.96", "&type=expense"],
  ["Net Savings per Month", SavingsPerMonthWidget, "K90,071,992,547,405.93", "K45,035,996,273,702.97", ""],
  ["Debt paid per Month", DebtPerMonthWidget, "€77,333,333,333,333.91", "€38,666,666,666,666.96", null],
] as const)("shows exact money and a half-cent average for %s", async (title, Widget, amount, average, type) => {
  await mount(<Widget />);
  const chart = within(await screen.findByRole("region", { name: title }));
  const feb = await chart.findByRole("button", { name: "Feb 2026" });
  const jan = chart.getByRole("button", { name: "Jan 2026" });
  expect(jan).toHaveAttribute("data-coordinate", "0");
  const januaryTip = hover(jan);
  expect(januaryTip.getByText("Jan 2026")).toBeVisible();
  expect(januaryTip.getByText(type === null ? "€0.00" : "K0.00")).toBeVisible();
  const februaryTip = hover(feb);
  expect(februaryTip.getByText("Feb 2026")).toBeVisible();
  expect(februaryTip.getByText(amount)).toBeVisible();
  expect(chart.getByTestId("trend-average").textContent).toBe(`Avg: ${average}`);
  fireEvent.click(feb);
  if (type === null) expect(navigate).not.toHaveBeenCalled();
  else expect(navigate).toHaveBeenCalledExactlyOnceWith(`/transactions?from=2026-02-01&to=2026-02-28${type}`);
});

it.each([
  ["missing income", IncomePerMonthWidget, "Income per Month",
    { annual: { ...annual, monthly: [february, { ...january, income: undefined }] } }, "K90,071,992,547,409.91"],
  ["malformed expenses", ExpensesPerMonthWidget, "Expenses per Month",
    { annual: { ...annual, monthly: [february, { ...january, expenses: money("missing") }] } }, "K81,111,111,111,111.91"],
  ["mixed net savings", SavingsPerMonthWidget, "Net Savings per Month",
    { annual: { ...annual, monthly: [february, { ...january, netSavings: money("67.88", "EUR") }] } }, "K90,071,992,547,405.93"],
  ["missing net savings", SavingsPerMonthWidget, "Net Savings per Month",
    { annual: { ...annual, monthly: [february, { ...january, netSavings: undefined }] } }, "K90,071,992,547,405.93"],
  ["mixed debt units", DebtPerMonthWidget, "Debt paid per Month",
    { debt: { ...debt, paymentTrend: [debt.paymentTrend[0], { period: "Jan 2026", amount: money("67.88", "USD") }] } },
    "€77,333,333,333,333.91"],
  ["no report unit for debt", DebtPerMonthWidget, "Debt paid per Month",
    { debt: { ...debt, range: { ...debt.range, currency: undefined } } }, null],
] as const)("leaves a visible gap and no average for %s", async (_case, Widget, title, reports, validAmount) => {
  await mount(<Widget />, reports);
  const chart = within(await screen.findByRole("region", { name: title }));
  const januaryBar = await chart.findByRole("button", { name: "Jan 2026" });
  expect(januaryBar).toHaveAttribute("data-coordinate", "absent");
  const tooltip = hover(januaryBar);
  expect(tooltip.getByText("Jan 2026")).toBeVisible();
  expect(tooltip.getByText("Amount unavailable")).toBeVisible();
  expect(tooltip.queryByText(/^(?:K|€|\$)\s*\d/)).not.toBeInTheDocument();
  expect(chart.queryByTestId("trend-average")).not.toBeInTheDocument();
  fireEvent.click(januaryBar);
  expect(navigate).not.toHaveBeenCalled();
  const februaryBar = chart.getByRole("button", { name: "Feb 2026" });
  if (validAmount === null) expect(februaryBar).toHaveAttribute("data-coordinate", "absent");
  else expect(hover(februaryBar).getByText(validAmount)).toBeVisible();
});

it("shows negative monthly net savings and keeps the signed average", async () => {
  await mount(<SavingsPerMonthWidget />, {
    annual: { ...annual, monthly: [january, { ...february, netSavings: money("-13.21") }] },
  });
  const chart = within(await screen.findByRole("region", { name: "Net Savings per Month" }));
  const feb = await chart.findByRole("button", { name: "Feb 2026" });
  expect(feb).toHaveAttribute("data-coordinate", "-13.21");
  expect(hover(feb).getByText("-K13.21")).toBeVisible();
  expect(chart.getByTestId("trend-average").textContent).toBe("Avg: -K6.61");
});

const monthlyTitles = ["Income per Month", "Expenses per Month", "Net Savings per Month", "Debt paid per Month"];
const monthlyCards = <><IncomePerMonthWidget /><ExpensesPerMonthWidget /><SavingsPerMonthWidget /><DebtPerMonthWidget /></>;

function elapsedMonth(month: number, label: string, income = "0.00", expenses = "0.00", savings = "0.00", debtPaid = "0.00") {
  return {
    ...january, month: label, periodStart: `2026-${String(month).padStart(2, "0")}-01`, monthIndex: month - 1,
    income: money(income), expenses: money(expenses), netSavings: money(savings), debtPaid: money(debtPaid),
  };
}

function elapsedReports(elapsedMonths: unknown, monthly: ReportsAnnualResponse["monthly"]) {
  return {
    annual: { ...annual, elapsedMonths, monthly },
    debt: { ...debt, elapsedMonths, paymentTrend: monthly.map(month => ({
      period: month.month, periodStart: month.periodStart, amount: money(month.debtPaid.amount, "EUR"),
    })) },
  };
}

const started = [
  elapsedMonth(1, "Opening bucket", "90071992547409.93", "3.00", "90071992547406.93", "12.02"),
  elapsedMonth(2, "Confirmed zero"),
  elapsedMonth(3, "Partial bucket", "6.00", "3.03", "2.97", "0.01"),
];
const remaining = Array.from({ length: 9 }, (_, index) => elapsedMonth(index + 4, `Future bucket ${index + 4}`));

it("orders three started months by their dates, counts zero and partial months, and excludes future placeholders", async () => {
  await mount(monthlyCards, elapsedReports(3, [...started, ...remaining].reverse()));
  const expected = [
    ["Income per Month", "K6.00", "K30,023,997,515,805.31"],
    ["Expenses per Month", "K3.03", "K2.01"],
    ["Net Savings per Month", "K2.97", "K30,023,997,515,803.30"],
    ["Debt paid per Month", "€0.01", "€4.01"],
  ] as const;

  for (const [title, amount, average] of expected) {
    const chart = within(await screen.findByRole("region", { name: title }));
    const current = await chart.findByRole("button", { name: "Partial bucket" });
    expect(chart.getAllByRole("button").map(bar => bar.textContent)).toEqual(["Opening bucket", "Confirmed zero", "Partial bucket"]);
    const zeroBar = chart.getByRole("button", { name: "Confirmed zero" });
    expect(zeroBar).toHaveAttribute("data-coordinate", "0");
    expect(hover(zeroBar).getByText(title === "Debt paid per Month" ? "€0.00" : "K0.00")).toBeVisible();
    expect(hover(current).getByText(amount)).toBeVisible();
    expect(chart.getByTestId("trend-average")).toHaveTextContent(`Avg: ${average}`);
    fireEvent.click(current);
  }
  expect(navigate.mock.calls).toEqual([
    ["/transactions?from=2026-03-01&to=2026-03-31&type=income"],
    ["/transactions?from=2026-03-01&to=2026-03-31&type=expense"],
    ["/transactions?from=2026-03-01&to=2026-03-31"],
  ]);
});

it.each([0, 13, -1, 3.5, "3"])("draws no monthly amounts when elapsedMonths is %s with no trustworthy started interval", async elapsed => {
  await mount(monthlyCards, elapsedReports(elapsed, [...started, ...remaining]));
  for (const title of monthlyTitles) {
    const chart = within(await screen.findByRole("region", { name: title }));
    expect(await chart.findByText(/No data for the selected period/)).toBeVisible();
    expect(chart.queryByRole("button")).not.toBeInTheDocument();
    expect(chart.queryByTestId("trend-average")).not.toBeInTheDocument();
  }
});

it("uses all twelve actual months when the entire year has started", async () => {
  const allMonths = Array.from({ length: 12 }, (_, index) => elapsedMonth(index + 1, `Month ${index + 1}`,
    index === 11 ? "12.12" : "0.00", "0.00", "0.00", index === 11 ? "24.12" : "0.00"));
  await mount(<><IncomePerMonthWidget /><DebtPerMonthWidget /></>, elapsedReports(12, allMonths.reverse()));

  for (const [title, amount, average] of [
    ["Income per Month", "K12.12", "K1.01"], ["Debt paid per Month", "€24.12", "€2.01"],
  ]) {
    const chart = within(await screen.findByRole("region", { name: title }));
    const last = await chart.findByRole("button", { name: "Month 12" });
    expect(chart.getAllByRole("button")).toHaveLength(12);
    expect(chart.getAllByRole("button")[0].textContent).toBe("Month 1");
    expect(hover(last).getByText(amount)).toBeVisible();
    expect(chart.getByTestId("trend-average")).toHaveTextContent(`Avg: ${average}`);
  }
});

it.each([
  { case: "missing started month", data: [started[0], started[2]], hidden: /Confirmed zero/ },
  { case: "duplicate started month", data: [...started, { ...started[2], month: "Conflicting bucket" }],
    hidden: /Partial bucket|Conflicting bucket/ },
  { case: "invalid month start", data: [started[0], started[1], { ...started[2], periodStart: "2026-03-15" }],
    hidden: /Partial bucket/ },
  { case: "out-of-year month start", data: [started[0], started[1], { ...started[2], periodStart: "2025-03-01" }],
    hidden: /Partial bucket/ },
])("preserves verified points without an average for a $case", async ({ data, hidden }) => {
  await mount(<><IncomePerMonthWidget /><DebtPerMonthWidget /></>, elapsedReports(3, [...data, ...remaining]));
  for (const title of ["Income per Month", "Debt paid per Month"]) {
    const chart = within(await screen.findByRole("region", { name: title }));
    expect(await chart.findByRole("button", { name: "Opening bucket" })).toBeVisible();
    expect(chart.queryByRole("button", { name: hidden })).not.toBeInTheDocument();
    expect(chart.queryByRole("button", { name: /Future bucket/ })).not.toBeInTheDocument();
    expect(chart.queryByTestId("trend-average")).not.toBeInTheDocument();
  }
});

it("keeps the viewer formatter for an ordinary numeric TrendingWidget", async () => {
  await mount(<TrendingWidget title="Plain monthly chart" description="Numeric values" data={[
    { label: "Jan", value: 0 }, { label: "Feb", value: 1250 },
  ]} />);
  const chart = within(await screen.findByRole("region", { name: "Plain monthly chart" }));
  expect(hover(await chart.findByRole("button", { name: "Feb" })).getByText("$1,250.00")).toBeVisible();
  const reference = chart.getByTestId("trend-average");
  expect(reference.textContent).toBe("Avg: $625.00");
  expect(reference).toHaveAttribute("data-coordinate", "625");
});
