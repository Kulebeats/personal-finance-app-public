/**
 * @vitest-environment jsdom
 *
 * The debt, expense-type and comparison charts show each amount exactly as the
 * server sent it, in the server's currency, and show a ratio as a percentage.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { Children, createContext, isValidElement, useContext, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { formatCurrency } from "@/lib/format";
import {
  DebtToIncomeComparisonWidget,
  IncomeVsExpensesComparisonWidget,
  NetWorthTrendWidget,
} from "../AnnualDashboardComparisonWidgets";
import { DebtAnalysisWidget } from "../DebtAnalysisWidget";
import { ExpenseClassificationWidget } from "../ExpenseClassificationWidget";

type Row = Record<string, unknown>;
type ChartProps = { children?: ReactNode; data?: Row[] };
type TooltipFormatter = (value: unknown, name: string, item: { dataKey: string; payload: Row }) => ReactNode;

const eur = (amount: string) => ({ amount, currency: "EUR" });
// One more than the largest integer a JavaScript number holds exactly.
const LARGE = "9007199254740993.27";
const LARGE_SHOWN = "€9,007,199,254,740,993.27";

const reports = vi.hoisted(() => ({ debt: {}, expenses: {}, annual: {}, netWorth: {} }));

vi.mock("@/hooks/use-reports", () => {
  const ready = (data: unknown) => ({ data, isLoading: false, error: null });
  return {
    useCurrentYearRange: () => ({ from: "2026-01-01", to: "2026-12-31", year: 2026 }),
    useReportsDebt: () => ready(reports.debt),
    useReportsExpenseClassification: () => ready(reports.expenses),
    useReportsAnnual: () => ready(reports.annual),
    useReportsNetWorth: () => ready(reports.netWorth),
  };
});
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
// The viewer's own display currency differs from the currency of the report.
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    formatCurrency: (amount: number | `${number}`, currency = "USD") => formatCurrency(amount, currency),
  }),
}));

const ChartRow = createContext<Row>({});

vi.mock("recharts", () => {
  const Stub = ({ children }: ChartProps) => <div>{children}</div>;
  // A pie keeps its rows on the Pie inside the chart, the others on the chart.
  const Chart = ({ children, data }: ChartProps) => {
    const pie = Children.toArray(children).find(child => isValidElement<ChartProps>(child) && child.props.data);
    const rows = data ?? (isValidElement<ChartProps>(pie) ? pie.props.data : undefined);
    return <ChartRow.Provider value={rows?.[0] ?? {}}>{children}</ChartRow.Provider>;
  };
  const Axis = ({ tickFormatter }: { tickFormatter?: (value: number) => string }) =>
    tickFormatter ? <span data-testid="value-tick">{tickFormatter(36)}</span> : null;
  return {
    BarChart: Chart, LineChart: Chart, AreaChart: Chart, PieChart: Chart,
    Bar: Stub, Line: Stub, Area: Stub, Pie: Stub, Cell: Stub, CartesianGrid: Stub,
    ResponsiveContainer: Stub, Legend: Stub, XAxis: () => null, YAxis: Axis,
  };
});
vi.mock("@/components/ui/chart", () => ({
  ChartContainer: ({ children }: ChartProps) => <div>{children}</div>,
  ChartTooltip: ({ content }: { content: ReactNode }) => <>{content}</>,
  // Hovering the first row: what the formatter prints for each of its values.
  ChartTooltipContent: ({ formatter }: { formatter?: TooltipFormatter }) => {
    const row = useContext(ChartRow);
    return (
      <ul data-testid="tooltip">
        {Object.entries(row).filter(([key, value]) => key && key !== "percent" && typeof value === "number").map(([key, value]) => {
          const name = key === "value" ? String(row.name) : key;
          return <li key={key}>{formatter ? formatter(value, name, { dataKey: key, payload: row }) : String(value)}</li>;
        })}
      </ul>
    );
  },
  ChartLegend: () => null,
  ChartLegendContent: () => null,
}));

const tooltip = () => Array.from(screen.getByTestId("tooltip").children, line => line.textContent);

afterEach(cleanup);

describe("report chart amounts", () => {
  it("shows debt totals, types and accounts exactly in the report's currency", () => {
    reports.debt = {
      totalDebt: eur(LARGE),
      debtByType: [{ type: "loan", balance: eur(LARGE), accounts: 1 }],
      topDebtAccounts: [{ id: "a", name: "Mortgage", balance: eur(LARGE), type: "loan" }],
    };
    render(<DebtAnalysisWidget />);
    expect(screen.getAllByText(LARGE_SHOWN)).toHaveLength(2);
    expect(screen.getByText(`(${LARGE_SHOWN})`)).toBeDefined();
    expect(tooltip()).toEqual([`loan: ${LARGE_SHOWN}`]);
  });

  it.each(["donut", "bar"] as const)("shows expense types exactly on the %s chart, and keeps a real zero", chartType => {
    reports.expenses = {
      total: eur(LARGE),
      classification: {
        fixed: { amount: eur(LARGE), percent: 100, categories: [] },
        variable: { amount: eur("0.00"), percent: 0, categories: [] },
        discretionary: { amount: eur("0.00"), percent: 0, categories: [] },
      },
    };
    render(<ExpenseClassificationWidget chartType={chartType} />);
    expect(screen.getByText(LARGE_SHOWN)).toBeDefined();
    expect(screen.getAllByText("€0.00")).toHaveLength(2);
    expect(tooltip()).toEqual([`Fixed: ${LARGE_SHOWN}`]);
  });

  it("shows compared amounts exactly in the report's currency", () => {
    reports.annual = {
      monthly: [{ month: "Jan 2026", periodStart: "2026-01-01", income: eur(LARGE), expenses: eur("-12.50") }],
    };
    render(<IncomeVsExpensesComparisonWidget aggregation="monthly" />);
    expect(tooltip()).toEqual([`Income: ${LARGE_SHOWN}`, "Expenses: -€12.50"]);
  });

  it("shows a net worth point exactly in the report's currency", () => {
    const date = "2026-01-31";
    const amount = eur(`-${LARGE}`);
    reports.netWorth = {
      range: { from: "2026-01-01", to: "2026-12-31", interval: "month", baseCurrency: "EUR" },
      historyCoverage: "snapshots",
      latest: { date, netWorth: amount, assets: eur("0.00"), liabilities: eur(LARGE) },
      series: [{ id: "Net Worth", data: [{ x: date, y: amount }] }],
    } satisfies ReportsNetWorthResponse;
    render(<NetWorthTrendWidget />);
    expect(tooltip()).toEqual([`Net Worth: -${LARGE_SHOWN}`]);
  });

  it("shows debt-to-income and its limit as percentages, never as money", () => {
    reports.annual = {
      monthly: [{ month: "Jan 2026", periodStart: "2026-01-01", income: eur("1000.00"), debtPaid: eur("255.00") }],
    };
    render(<DebtToIncomeComparisonWidget />);
    expect(tooltip()).toEqual(["DTI (%): 25.5%", "Healthy Limit (36%): 36.0%"]);
    expect(screen.getByTestId("value-tick").textContent).toBe("36%");
  });
});
