/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsProvider, useSettings } from "@/contexts/SettingsContext";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import type { ReportsAnnualResponse } from "@shared/reports";
import MonthlyTrendsWidget from "../MonthlyTrendsWidget";

vi.mock("wouter", async original => ({
  ...await original<typeof import("wouter")>(),
  useSearch: () => "year=2026",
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
  type PlotProps = { dataKey: DataKey; name?: string; tickFormatter?: (value: string, index: number) => string };
  type Entry = { dataKey: DataKey; name: string; value: number | null; payload: Row };
  type Hover = { label: string; payload: Entry[] };
  const Hovered = createContext<Hover | undefined>(undefined);
  const XAxis = () => null;
  const Series = () => null;
  const read = (row: Row, key: DataKey) => typeof key === "function" ? key(row) : row[key];

  // Simulate only Recharts' hover payload. The chart supplies the keys, numeric coordinates
  // and original row. ChartTooltipContent itself invokes the real series formatter.
  const plot = (mode: string) => ({ data, children }: { data: Row[]; children: ReactNode }) => {
    const [hover, setHover] = useState<Hover>();
    const nodes = Children.toArray(children).filter(isValidElement<PlotProps>);
    const axis = nodes.find(node => node.type === XAxis);
    if (!axis) throw new Error("Expected the trends chart to supply an XAxis");
    const series = nodes.filter(node => node.type === Series);
    return <div aria-label={`${mode} chart buckets`} role="group">
      <Hovered.Provider value={hover}>
        {data.map((row, index) => {
          const label = String(read(row, axis.props.dataKey));
          const tick = axis.props.tickFormatter?.(label, index) ?? label;
          return <button type="button" key={label} onMouseEnter={() => {
            const payload = series.map(({ props }) => {
              const coordinate = read(row, props.dataKey);
              if (coordinate != null && typeof coordinate !== "number") throw new Error("Expected numeric chart geometry");
              return { dataKey: props.dataKey, name: props.name ?? String(props.dataKey), value: coordinate ?? null, payload: row };
            });
            setHover({ label, payload });
          }}>{tick}</button>;
        })}
        {children}
      </Hovered.Provider>
    </div>;
  };

  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
    BarChart: plot("Bar"), LineChart: plot("Line"), AreaChart: plot("Area"),
    Bar: Series, Line: Series, Area: Series, XAxis, YAxis: () => null, CartesianGrid: () => null, Legend: () => null,
    Tooltip: ({ content, filterNull = true }: { content: ReactElement<Hover & { active: boolean }>; filterNull?: boolean }) => {
      const hover = useContext(Hovered);
      if (!hover) return null;
      const payload = hover.payload.filter(item => !filterNull || item.value !== null);
      return <div role="tooltip">
        {cloneElement(content, { active: true, label: hover.label, payload })}
        {hover.payload.map(({ dataKey, name, value }) => (
          <span key={name} hidden data-testid={`coordinate-${typeof dataKey === "string" ? dataKey : name}`}>
            {value === null ? "absent" : String(value)}
          </span>
        ))}
      </div>;
    },
  };
});

const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const zero = money("0.00");
type Month = ReportsAnnualResponse["monthly"][number];
function month(monthIndex: number, label: string, income: string, expenses: string, netSavings: string): Month {
  return {
    month: `${label} 2026`, periodStart: `2026-${String(monthIndex + 1).padStart(2, "0")}-01`, monthIndex,
    income: money(income), expenses: money(expenses), savingsContributions: money("44.25"), netSavings: money(netSavings),
    debtPaid: zero, netWorthChange: zero, savingsRate: 0, netSavingsRate: 0,
  };
}

const january = month(0, "Jan", "90071992547409.93", "81111111111111.93", "71234567890123.96");
const february = month(1, "Feb", "1220.08", "22.05", "17.22");
const april = month(3, "Apr", "17.03", "12.34", "1.19");
const monthly = [january, february, april];
const expected = {
  monthly: [
    ["Jan", "90071992547409.93", "81111111111111.93", "71234567890123.96"],
    ["Feb", "1220.08", "22.05", "17.22"],
  ],
  quarterly: [["Q1", "90071992548630.01", "81111111111133.98", "71234567890141.18"], ["Q2", "17.03", "12.34", "1.19"]],
  annual: [["2026", "90071992548647.04", "81111111111146.32", "71234567890142.37"]],
} as const;

type NumberFormat = "US" | "EU";
type Group = keyof typeof expected;
let client: QueryClient | undefined;
const originalTheme = document.documentElement.className;
afterEach(() => {
  cleanup();
  client?.clear();
  setCalendarTimeZone(null);
  document.documentElement.className = originalTheme;
  vi.unstubAllGlobals();
});

function ViewerTrends({ aggregation }: { aggregation: Group }) {
  const viewer = useSettings();
  if (viewer.isLoading) return null;
  return <div data-testid="viewer-preferences" data-currency={viewer.currency} data-number-format={viewer.numberFormat}>
    <MonthlyTrendsWidget aggregation={aggregation} />
  </div>;
}

async function mount(numberFormat: NumberFormat, grouping: Group, months: unknown = monthly, elapsedMonths?: unknown) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") === "GET" && url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: { settings: {
        userId: "synthetic-viewer", currency: "USD", numberFormat, timezone: "Africa/Lusaka", theme: "light",
      } } });
    }
    if ((init?.method ?? "GET") === "GET" && url.pathname === "/api/reports/annual" && url.searchParams.get("year") === "2026") {
      return Response.json({ success: true, data: { baseCurrency: "ZMW", year: 2026, monthly: months, elapsedMonths } });
    }
    throw new Error(`Unexpected report request ${init?.method ?? "GET"} ${url.href}`);
  }));
  const tree = (aggregation: Group) => (
    <QueryClientProvider client={queryClient}><SettingsProvider>
      <ViewerTrends aggregation={aggregation} />
    </SettingsProvider></QueryClientProvider>
  );
  const view = render(tree(grouping));
  const viewer = await screen.findByTestId("viewer-preferences");
  expect(viewer).toHaveAttribute("data-currency", "USD");
  expect(viewer).toHaveAttribute("data-number-format", numberFormat);
  if (elapsedMonths === undefined) await screen.findByRole("group", { name: "Bar chart buckets" });
  return (aggregation: Group) => view.rerender(tree(aggregation));
}

function kwacha(amount: string, format: NumberFormat) {
  const [whole, fraction] = amount.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, format === "EU" ? "." : ",");
  return `K${grouped}${format === "EU" ? "," : "."}${fraction}`;
}

function hoverBucket(mode: string, label: string) {
  const chart = within(screen.getByRole("group", { name: `${mode} chart buckets` }));
  fireEvent.mouseEnter(chart.getByRole("button", { name: label }));
  return within(screen.getByRole("tooltip"));
}

it.each([["Bar", "US"], ["Bar", "EU"], ["Line", "EU"], ["Area", "EU"]] as const)(
  "shows exact report money in %s tooltips with %s viewer formatting", async (mode, format) => {
    const group = await mount(format, "monthly");
    if (mode !== "Bar") fireEvent.click(screen.getByLabelText(`Switch to ${mode} chart`));
    for (const aggregation of ["monthly", "quarterly", "annual"] as const) {
      group(aggregation);
      for (const [label, income, expenses, netSavings] of expected[aggregation]) {
        const tip = hoverBucket(mode, label);
        expect(tip.getByText(label)).toBeVisible();
        for (const amount of [income, expenses, netSavings]) expect(tip.getByText(kwacha(amount, format))).toBeVisible();
      }
    }
  },
);

it.each([
  ["another currency", money("22.05", "USD")],
  ["a malformed amount", money("missing")],
] as const)("does not plot or invent a quarterly expense from %s", async (_case, expenses) => {
  await mount("US", "quarterly", [january, { ...february, expenses }, april]);
  const tip = hoverBucket("Bar", "Q1");
  expect(tip.getByText("Q1")).toBeVisible();
  expect(tip.getByText(kwacha("90071992548630.01", "US"))).toBeVisible();
  expect(tip.getByText(kwacha("71234567890141.18", "US"))).toBeVisible();
  expect(tip.getByText("Amount unavailable")).toBeVisible();
  expect(tip.getAllByText(/^(?:K|\$)\s*\d/)).toHaveLength(2);
  expect(tip.getByTestId("coordinate-expenses")).toHaveTextContent(/^absent$/);
  expect(tip.queryByText(/^(?:(?:K|\$)\s*)?0\.00$/)).not.toBeInTheDocument();
});

it("keeps negative and genuine zero net savings in the monthly trend", async () => {
  await mount("US", "monthly", [
    { ...january, netSavings: money("-13.21") }, { ...february, netSavings: zero },
  ]);
  const januaryTip = hoverBucket("Bar", "Jan");
  expect(januaryTip.getByTestId("coordinate-savings")).toHaveTextContent(/^-13\.21$/);
  expect(januaryTip.getByText("-K13.21")).toBeVisible();
  const februaryTip = hoverBucket("Bar", "Feb");
  expect(februaryTip.getByTestId("coordinate-savings")).toHaveTextContent(/^0$/);
  expect(februaryTip.getByText("K0.00")).toBeVisible();
});

it.each([
  ["missing", undefined],
  ["another currency", money("17.22", "USD")],
  ["malformed", money("missing")],
] as const)("leaves the quarterly net savings unavailable when a month is %s", async (_case, netSavings) => {
  await mount("US", "quarterly", [january, { ...february, netSavings }, april]);
  const tip = hoverBucket("Bar", "Q1");
  expect(tip.getByText(kwacha("90071992548630.01", "US"))).toBeVisible();
  expect(tip.getByText(kwacha("81111111111133.98", "US"))).toBeVisible();
  expect(tip.getByText("Amount unavailable")).toBeVisible();
  expect(tip.getByTestId("coordinate-savings")).toHaveTextContent(/^absent$/);
  expect(tip.queryByText("K88.50")).not.toBeInTheDocument();
});

const startedMonths = [
  { ...january, netSavings: money("8960881436298.00") },
  month(1, "Feb", "0.00", "0.00", "0.00"),
  month(2, "Mar", "1.20", "0.05", "1.15"),
  { ...april, netSavings: money("4.69") },
];
const futureMonths = Array.from({ length: 8 }, (_, index) => month(index + 4, `Future ${index + 5}`, "0.00", "0.00", "0.00"));

it("groups the dated started months in order and shows a partial second quarter without future quarters", async () => {
  const regroup = await mount("US", "quarterly", [...startedMonths, ...futureMonths].reverse(), 4);
  const chart = within(await screen.findByRole("group", { name: "Bar chart buckets" }));
  expect(chart.getAllByRole("button").map(button => button.textContent)).toEqual(["Q1", "Q2"]);

  const q1 = hoverBucket("Bar", "Q1");
  for (const amount of ["90071992547411.13", "81111111111111.98", "8960881436299.15"]) {
    expect(q1.getByText(kwacha(amount, "US"))).toBeVisible();
  }
  const q2 = hoverBucket("Bar", "Q2");
  for (const amount of ["17.03", "12.34", "4.69"]) expect(q2.getByText(kwacha(amount, "US"))).toBeVisible();

  regroup("monthly");
  expect(chart.getAllByRole("button").map(button => button.textContent)).toEqual(["Jan", "Feb", "Mar", "Apr"]);
  const feb = hoverBucket("Bar", "Feb");
  expect(feb.getAllByText("K0.00")).toHaveLength(3);
  for (const key of ["income", "expenses", "savings"]) expect(feb.getByTestId(`coordinate-${key}`)).toHaveTextContent(/^0$/);
});

it("includes December in a completed year", async () => {
  const december = month(11, "Dec", "55.10", "17.01", "38.09");
  await mount("US", "monthly", [...startedMonths, ...futureMonths.slice(0, 7), december].reverse(), 12);
  const chart = within(await screen.findByRole("group", { name: "Bar chart buckets" }));
  expect(chart.getAllByRole("button")).toHaveLength(12);
  expect(hoverBucket("Bar", "Dec").getByText("K38.09")).toBeVisible();
});

it("shows the existing empty state when no month has started", async () => {
  await mount("US", "quarterly", Array.from({ length: 12 }, (_, index) => month(index, `Future ${index + 1}`, "0.00", "0.00", "0.00")), 0);
  expect(await screen.findByText("No data for this year. Add transactions or change the year.")).toBeVisible();
  expect(screen.queryByRole("group", { name: "Bar chart buckets" })).not.toBeInTheDocument();
});

it.each([
  ["missing started month", [startedMonths[0], startedMonths[2], startedMonths[3]], 4],
  ["conflicting started month", [...startedMonths, month(2, "Duplicate", "50.00", "10.00", "40.00")], 4],
  ["invalid date", [...startedMonths.slice(0, 3), { ...startedMonths[3], periodStart: "2026-04-15" }], 4],
  ["invalid elapsed count", startedMonths, "4"],
] as const)("withholds grouped sums for a %s", async (_case, months, elapsedMonths) => {
  await mount("US", "quarterly", [...months, ...futureMonths], elapsedMonths);
  expect(await screen.findByText("Monthly data unavailable for this period.")).toBeVisible();
  expect(screen.queryByRole("group", { name: "Bar chart buckets" })).not.toBeInTheDocument();
});
