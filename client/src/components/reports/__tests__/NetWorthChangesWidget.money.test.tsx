/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MoneyDto } from "@shared/money";
import type { ReportsNetWorthChangesResponse } from "@shared/reports";
import { formatCurrency } from "@/lib/format";
import { NetWorthChangesWidget } from "../NetWorthChangesWidget";
import { NetWorthChangeWidget } from "../AnnualDashboardMonthlyWidgets";

type ChangesFixture = Omit<ReportsNetWorthChangesResponse, "range"> & {
  range?: ReportsNetWorthChangesResponse["range"];
};
type Period = ReportsNetWorthChangesResponse["periods"][number];
type Row = Record<string, unknown>;
type ChildrenProps = { children?: ReactNode };
type ChartProps = ChildrenProps & { data?: Row[] };
type TooltipItem = { dataKey: string; name: string; value: unknown; payload: Row };
type TooltipContentProps = { active: boolean; label: string; payload: TooltipItem[] };

const yearRange = { from: "2026-01-01", to: "2026-12-31", year: 2026 };
const reports = vi.hoisted(() => ({ data: undefined as ChangesFixture | undefined, bars: vi.fn() }));
vi.mock("@/hooks/use-reports", () => ({
  useCurrentYearRange: () => yearRange,
  useReportsNetWorthChanges: () => ({ data: reports.data, isLoading: false, error: null }),
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({
    currency: "USD",
    formatCurrency: (amount: Parameters<typeof formatCurrency>[0], currency = "USD") =>
      formatCurrency(amount, currency),
  }),
}));

vi.mock("recharts", async importOriginal => {
  const actual = await importOriginal<typeof import("recharts")>();
  const { Children, cloneElement, createContext, isValidElement, useContext } = await import("react");
  const BarContext = createContext<{ rows: Row[]; dataKey: string } | null>(null);
  const Container = ({ children }: ChildrenProps) => <>{children}</>;
  const Bar = ({ children }: ChildrenProps & { dataKey: string }) => <>{children}</>;
  const BarChart = ({ data = [], children }: ChartProps) => {
    const series = Children.toArray(children).find(child =>
      isValidElement<{ dataKey: string }>(child) && child.type === Bar,
    );
    const dataKey = isValidElement<{ dataKey: string }>(series) ? series.props.dataKey : "";
    reports.bars(dataKey, data);
    return <BarContext.Provider value={dataKey ? { rows: data, dataKey } : null}>{children}</BarContext.Provider>;
  };
  const Tooltip = ({ content, filterNull = true }: {
    content?: ReactElement<TooltipContentProps>;
    filterNull?: boolean;
  }) => {
    const chart = useContext(BarContext);
    if (!chart || !isValidElement<TooltipContentProps>(content)) return null;
    // Replay each hovered row through the real ChartTooltipContent and its registered series.
    return chart.rows.map(row => {
      const label = String(row.label);
      const value = row[chart.dataKey];
      const payload = filterNull && value == null ? [] : [{ dataKey: chart.dataKey, name: chart.dataKey, value, payload: row }];
      return (
        <div key={label} role="group" aria-label={"Tooltip for " + label}>
          {cloneElement(content, { active: true, label, payload })}
        </div>
      );
    });
  };
  return {
    ...actual,
    BarChart, Bar, Tooltip, ResponsiveContainer: Container, Cell: () => null,
    CartesianGrid: () => null, XAxis: () => null, YAxis: () => null,
    ReferenceLine: ({ y, label }: { y: number; label: { value: string } }) => (
      <div data-testid="monthly-average-line" data-y={y}>{label.value}</div>
    ),
  };
});

const eur = (amount: string): MoneyDto => ({ amount, currency: "EUR" });
const range = { from: yearRange.from, to: yearRange.to, currency: "EUR" };
const LARGE = "9007199254740993.27";
const LARGE_SHOWN = "€9,007,199,254,740,993.27";
const HALF = "4503599627370496.64";
const HALF_SHOWN = "€4,503,599,627,370,496.64";

function report(totalChange: MoneyDto, avgMonthlyChange: MoneyDto | null, periods: Period[]): ChangesFixture {
  return { range, totalChange, avgMonthlyChange, periods, historyCoverage: "snapshots", insufficientHistory: false };
}

function mountBoth() {
  render(<><NetWorthChangesWidget /><NetWorthChangeWidget /></>);
  return {
    summary: within(screen.getByRole("region", { name: "Net Worth Changes" })),
    chart: within(screen.getByRole("region", { name: "Net Worth Change" })),
  };
}

function assertTooltips(widgets: ReturnType<typeof mountBoth>, month: string, expected: string) {
  for (const widget of [widgets.summary, widgets.chart]) {
    const tooltip = within(widget.getByRole("group", { name: "Tooltip for " + month }));
    expect(tooltip.getByText(expected, { exact: true })).toBeVisible();
  }
}

afterEach(() => {
  cleanup();
  reports.data = undefined;
  reports.bars.mockClear();
});

describe("net-worth changes preserve published money", () => {
  it.each([
    { description: "increase", sign: "", start: "100.00", end: "9007199254741093.27" },
    { description: "decrease", sign: "-", start: "9007199254741093.27", end: "100.00" },
  ])("renders an exact EUR $description in both tooltips and the published average", ({ sign, start, end }) => {
    const amount = sign + LARGE;
    const average = sign + HALF;
    const shownAmount = sign + LARGE_SHOWN;
    const shownAverage = sign + HALF_SHOWN;
    reports.data = {
      ...report(eur(amount), eur(average), [{
        period: "2026-03-31", startPeriod: "2026-01-31", spansGap: true,
        startNetWorth: eur(start), endNetWorth: eur(end),
        change: eur(amount), changePct: Number(amount) / Number(start) * 100,
      }]),
      missingMonths: ["2026-02"],
    };
    const widgets = mountBoth();
    expect(widgets.summary.getByText("Total Change").nextElementSibling?.textContent).toBe(shownAmount);
    expect(widgets.summary.getByText("Avg/Month").nextElementSibling?.textContent).toBe((sign || "+") + HALF_SHOWN);
    expect(widgets.summary.getByText(/1 month has no net worth snapshot/)).toBeVisible();
    expect(widgets.chart.getByTestId("monthly-average-line").textContent).toBe("Avg/Month: " + shownAverage);
    expect(widgets.chart.getByTestId("monthly-average-line")).toHaveAttribute("data-y", String(Number(average)));
    for (const dataKey of ["change", "value"]) {
      expect(reports.bars).toHaveBeenCalledWith(dataKey, [
        expect.objectContaining({ label: "Jan–Mar", [dataKey]: Number(amount), money: eur(amount) }),
      ]);
    }
    assertTooltips(widgets, "Jan–Mar", shownAmount);
  });

  it("keeps a small negative result and distinguishes a measured zero bar", () => {
    reports.data = report(eur("-0.05"), eur("-0.02"), [
      {
        period: "2026-03-31", startPeriod: "2026-01-31", spansGap: true,
        startNetWorth: eur("250.00"), endNetWorth: eur("249.95"), change: eur("-0.05"), changePct: -0.02,
      },
      {
        period: "2026-04-30", startPeriod: "2026-03-31",
        startNetWorth: eur("249.95"), endNetWorth: eur("249.95"), change: eur("0.00"), changePct: 0,
      },
    ]);
    const widgets = mountBoth();
    expect(widgets.summary.getByText("Total Change").nextElementSibling).toHaveTextContent("-€0.05");
    expect(widgets.summary.getByText("Avg/Month").nextElementSibling).toHaveTextContent("-€0.02");
    expect(widgets.chart.getByTestId("monthly-average-line")).toHaveTextContent("Avg/Month: -€0.02");
    expect(widgets.chart.getByTestId("monthly-average-line")).toHaveAttribute("data-y", "-0.02");
    for (const dataKey of ["change", "value"]) {
      expect(reports.bars).toHaveBeenCalledWith(dataKey, [
        expect.objectContaining({ label: "Jan–Mar", [dataKey]: -0.05 }),
        expect.objectContaining({ label: "Apr", [dataKey]: 0 }),
      ]);
    }
    assertTooltips(widgets, "Jan–Mar", "-€0.05");
    assertTooltips(widgets, "Apr", "€0");
  });

  it("renders a published zero total and average without treating either as missing", () => {
    reports.data = report(eur("0.00"), eur("0.00"), [{
      period: "2026-02-28", startPeriod: "2026-01-31",
      startNetWorth: eur("100.00"), endNetWorth: eur("100.00"), change: eur("0.00"), changePct: 0,
    }]);
    const widgets = mountBoth();
    expect(widgets.summary.getByText("Total Change").nextElementSibling).toHaveTextContent(/^€0$/);
    expect(widgets.summary.getByText("Avg/Month").nextElementSibling).toHaveTextContent(/^\+€0$/);
    expect(widgets.chart.getByTestId("monthly-average-line")).toHaveTextContent(/^Avg\/Month: €0$/);
    expect(widgets.chart.getByTestId("monthly-average-line")).toHaveAttribute("data-y", "0");
    assertTooltips(widgets, "Feb", "€0");
  });

  it("leaves a different-currency amount unpriced and keeps the matching sibling", () => {
    const wrongUnit = { amount: "12.34", currency: "ZMW" };
    reports.data = report(wrongUnit, wrongUnit, [
      {
        period: "2026-02-28", startPeriod: "2026-01-31",
        startNetWorth: eur("100.00"), endNetWorth: eur("112.34"), change: wrongUnit, changePct: 12.34,
      },
      {
        period: "2026-03-31", startPeriod: "2026-02-28",
        startNetWorth: eur("112.34"), endNetWorth: eur("112.59"), change: eur("0.25"), changePct: 0.22,
      },
    ]);
    const widgets = mountBoth();
    expect(widgets.summary.getByText("Total Change").nextElementSibling).toHaveTextContent(/^Unavailable$/);
    expect(widgets.summary.getByText("Avg/Month").nextElementSibling).toHaveTextContent(/^Unavailable$/);
    expect(widgets.chart.queryByTestId("monthly-average-line")).not.toBeInTheDocument();
    for (const dataKey of ["change", "value"]) {
      expect(reports.bars).toHaveBeenCalledWith(dataKey, [
        expect.objectContaining({ label: "Feb", [dataKey]: null, money: null }),
        expect.objectContaining({ label: "Mar", [dataKey]: 0.25, money: eur("0.25") }),
      ]);
    }
    assertTooltips(widgets, "Feb", "Amount unavailable");
    assertTooltips(widgets, "Mar", "€0.25");
  });

  it.each([
    { description: "missing", legacyRange: undefined },
    { description: "blank", legacyRange: { ...range, currency: "" } },
  ])("keeps a legacy month and neutral amount with a $description report unit", ({ legacyRange }) => {
    reports.data = {
      ...report(eur("400.00"), null, [{
        period: "Jan", startNetWorth: eur("1000.00"), endNetWorth: eur("1400.00"), change: eur("400.00"), changePct: 40,
      }]),
      range: legacyRange,
    };
    const widgets = mountBoth();
    expect(widgets.summary.getByText("Total Change").nextElementSibling).toHaveTextContent(/^400$/);
    expect(widgets.summary.getByText("Avg/Month").nextElementSibling).toHaveTextContent(/^Unavailable$/);
    expect(widgets.chart.queryByTestId("monthly-average-line")).not.toBeInTheDocument();
    assertTooltips(widgets, "Jan", "400");
  });
});
