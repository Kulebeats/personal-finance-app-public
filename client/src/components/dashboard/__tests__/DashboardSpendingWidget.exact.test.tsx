/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsSpendingTrendResponse } from "@shared/reports";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { reportKeys } from "@/hooks/use-reports";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import DashboardSpendingWidget from "../DashboardSpendingWidget";

vi.mock("recharts", async () => {
  const { Children, isValidElement } = await import("react");
  type Point = Record<string, unknown>;
  type Entry = { dataKey: string; name: string; value: number; payload: Point };
  type ChartChild = {
    dataKey?: string; name?: string;
    formatter?: (value: number, name: string, entry: Entry, index: number, payload: Entry[]) => ReactNode;
    labelFormatter?: (label: string, payload: Entry[]) => string;
  };
  const Area = () => null;
  const XAxis = () => null;
  const Tooltip = () => null;
  return {
    Area, XAxis, Tooltip, CartesianGrid: () => null, YAxis: () => null,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <>{children}</>,
    AreaChart: ({ data, children }: { data: Point[]; children: ReactNode }) => {
      const nodes = Children.toArray(children)
        .filter((child): child is ReactElement<ChartChild> => isValidElement<ChartChild>(child));
      const labelKey = nodes.find(child => child.type === XAxis)?.props.dataKey;
      const tooltip = nodes.find(child => child.type === Tooltip)?.props;
      const series = nodes.filter(child => child.type === Area).flatMap(({ props: { dataKey, name } }) =>
        dataKey && name ? [{ dataKey, name }] : []);
      if (!labelKey || !tooltip) throw new Error("Spending trend must wire the chart axis and tooltip");
      return <>{data.map((point, index) => {
        // Recharts supplies the original point on each entry and skips null coordinates by default.
        const payload = series.flatMap(item => {
          const value = point[item.dataKey];
          if (value == null) return [];
          if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid plot coordinate");
          return [{ ...item, value, payload: point }];
        });
        const label = String(point[labelKey]);
        return (
          <div key={index} role="tooltip" aria-label={tooltip.labelFormatter?.(label, payload) ?? label}>
            {payload.map((entry, itemIndex) => {
              const formatted = tooltip.formatter?.(entry.value, entry.name, entry, itemIndex, payload) ?? entry.value;
              const [amount, name] = Array.isArray(formatted) ? formatted : [formatted, entry.name];
              return <output key={entry.dataKey} data-series={entry.name} aria-label={String(name)}>{amount}</output>;
            })}
          </div>
        );
      })}</>;
    },
  };
});

const identity = { subject: "spending-trend-viewer", household: "spending-trend-household" };
const timezone = "Africa/Lusaka";
const endpoint = "/api/reports/spending/trend";
const month = { from: "2026-03-01", to: "2026-03-31", interval: "day" } as const;
const weeks = { from: "2026-01-01", to: "2026-03-17", interval: "week" } as const;
const year = { from: "2026-01-01", to: "2026-12-31", interval: "month" } as const;
const privateDiagnostic = "Private spending report diagnostic";
const headerAmount = "$90.071.992.547.409,93";
const money = (amount: string, currency = "USD") => ({ amount, currency });
const response = (data: unknown) => Response.json({ success: true, data });
type Range = Omit<ReportsSpendingTrendResponse["range"], "baseCurrency">;

function report(
  range: Range, current: string, series: ReportsSpendingTrendResponse["series"],
  previous?: string, compare: ReportsSpendingTrendResponse["compare"] = "previous_period",
): ReportsSpendingTrendResponse {
  return {
    range: { ...range, baseCurrency: "USD" }, compare, series,
    totals: { current: money(current), ...(previous === undefined ? {} : { previous: money(previous) }) },
  };
}

const confirmed = report(month, "90071992547409.93", [
  { date: "2026-03-02", current: money("90071992547409.94"), previous: money("90071992547409.92") },
  { date: "2026-03-03T23:30:00-08:00", current: money("-0.01") },
  { date: "2026-03-04", current: money("0.00"), previous: money("0.00") },
], "90071992547409.92");
const params = (range: Range, compare = true) => ({
  ...range, timezone, ...(compare ? { compare: "previous_period" as const } : {}),
});
const get = (range: Range = month, compare = true) => ({ ...params(range, compare), method: "GET", ...identity });
let client: QueryClient | undefined;
let rootClassName: string;

beforeEach(() => {
  activateOperationLifetime(createOperationLifetime(identity));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-17T12:00:00Z"));
  setHouseholdCalendarTimeZone(timezone);
  rootClassName = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const read = vi.fn(async (_request: Record<string, string | null>) => response(confirmed));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname === endpoint) {
      const headers = new Headers(init?.headers);
      return read({ ...Object.fromEntries(url.searchParams), method,
        subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") });
    }
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return response({ settings: { userId: identity.subject, theme: "light", currency: "ZMW", numberFormat: "EU", timezone } });
    }
    throw new Error(`Unexpected spending trend fixture request ${method} ${url.pathname}`);
  });
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><DashboardSpendingWidget /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { read, queryClient, show, user: userEvent.setup() };
}

function shownTotal(amount: string) {
  return waitFor(() => expect(within(screen.getByText("Spending", { exact: true }).parentElement!)
    .getByText(amount, { exact: true })).toBeInTheDocument());
}

const tooltip = (name: string) => within(screen.getByRole("tooltip", { name }));
const decline = () => Response.json({ success: false, error: { message: privateDiagnostic } }, { status: 403 });

async function select(user: ReturnType<typeof userEvent.setup>, control: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: control }));
  await user.click(screen.getByRole("option", { name: option }));
}

it("uses exact report-currency cents in the header and both tooltip series", async () => {
  const { read, show } = setup();
  show();
  await shownTotal(headerAmount);
  const selected = tooltip("Day 2").getByLabelText("Selected period");
  const previous = tooltip("Day 2").getByLabelText("Previous period");
  expect(selected).toHaveAttribute("data-series", "Selected period");
  expect(previous).toHaveAttribute("data-series", "Previous period");
  expect(selected).toHaveTextContent("$90.071.992.547.409,94");
  expect(previous).toHaveTextContent("$90.071.992.547.409,92");
  expect(tooltip("Day 3").getByLabelText("Selected period")).toHaveTextContent("-$0,01");
  expect(tooltip("Day 3").queryByLabelText("Previous period")).not.toBeInTheDocument();
  expect(tooltip("Day 4").getByLabelText("Previous period")).toHaveTextContent("$0,00");
  expect(screen.getByText("Some previous-period values are unavailable.")).toBeInTheDocument();
  expect(read.mock.calls).toEqual([[get()]]);
});

it("shows a confirmed zero total and discloses when no previous bucket values are available", async () => {
  const { read, show } = setup();
  read.mockResolvedValueOnce(response(report(month, "0.00", [{ date: "2026-03-01", current: money("0.00") }], "0.00")));
  show();
  await shownTotal("$0,00");
  expect(tooltip("Day 1").getByLabelText("Selected period")).toHaveTextContent("$0,00");
  expect(tooltip("Day 1").queryByLabelText("Previous period")).not.toBeInTheDocument();
  expect(screen.getByText("Previous period unavailable.")).toBeInTheDocument();
  expect(screen.queryByText("No spending data for this period.")).not.toBeInTheDocument();
});

const weekly = report(weeks, "30.50", [
  { date: "2025-12-29", current: money("24.25"), previous: money("9.00") },
  { date: "2026-01-05", current: money("6.25"), previous: money("0.00") },
], "9.00");

it("selects weekly and full-year ranges, then makes a distinct GET with comparison off", async () => {
  const { read, show, user } = setup();
  show();
  await shownTotal(headerAmount);

  read.mockResolvedValueOnce(response(weekly));
  await select(user, "Spending period", "Last 3 months");
  await shownTotal("$30,50");
  const firstWeek = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" })
    .format(new Date("2025-12-29T00:00:00Z"));
  expect(tooltip(`Week of ${firstWeek}`).getByLabelText("Selected period")).toHaveTextContent("$24,25");

  const futureBucket = { date: "2026-12-01", current: money("0.00") };
  const monthly = [
    { date: "2026-03-01", current: money("45.25"), previous: money("0.00") },
    { ...futureBucket, previous: money("0.00") },
  ];
  read.mockResolvedValueOnce(response(report(year, "45.25", monthly, "0.00")));
  await select(user, "Spending period", "Year");
  await shownTotal("$45,25");
  expect(screen.getByText("Year 2026")).toBeInTheDocument();
  expect(screen.queryByText(/\bYTD\b|year to date/i)).not.toBeInTheDocument();
  const december = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" })
    .format(new Date("2026-12-01T00:00:00Z"));
  expect(tooltip(december).getByLabelText("Selected period")).toHaveTextContent("$0,00");
  expect(tooltip(december).getByLabelText("Previous period")).toHaveTextContent("$0,00");

  const withoutPrevious = [{ date: "2026-03-01", current: money("47.50") }, futureBucket];
  read.mockResolvedValueOnce(response(report(year, "47.50", withoutPrevious, undefined, "none")));
  await select(user, "Compare with", "No comparison");
  await shownTotal("$47,50");
  const march = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" })
    .format(new Date("2026-03-01T00:00:00Z"));
  expect(tooltip(march).getByLabelText("Selected period")).toHaveTextContent("$47,50");
  expect(tooltip(december).getByLabelText("Selected period")).toHaveTextContent("$0,00");
  expect(tooltip(december).queryByLabelText("Previous period")).not.toBeInTheDocument();
  expect(screen.queryByText("Previous period", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText("Previous period unavailable.")).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([[get()], [get(weeks)], [get(year)], [get(year, false)]]);
});

it("withholds a no-comparison response that still sends previous amounts", async () => {
  const { read, show, user } = setup();
  show();
  await shownTotal(headerAmount);

  read.mockResolvedValueOnce(response({ ...confirmed, compare: "none" }));
  await select(user, "Compare with", "No comparison");
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load spending trend");
  expect(screen.queryByText(headerAmount)).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([[get()], [get(month, false)]]);
});

it.each([
  { problem: "a mismatched range", body: { ...confirmed, range: { ...confirmed.range, to: "2026-03-30" } } },
  { problem: "a malformed current amount", body: { ...confirmed, totals: { current: money("12x") } } },
  { problem: "a wrong-currency plot value", body: { ...confirmed, series: [
    { ...confirmed.series[0], previous: money("19.00", "ZMW") }, ...confirmed.series.slice(1),
  ] } },
  { problem: "a nonzero report with no buckets", body: { ...confirmed, series: [] } },
])("withholds $problem and retries the same signed GET", async ({ body }) => {
  const { read, show, user } = setup();
  read.mockResolvedValueOnce(response(body));
  show();
  const error = await screen.findByRole("alert");
  expect(error).toHaveTextContent("Unable to load spending trend");
  expect(screen.queryByText(headerAmount)).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(screen.queryByText("No spending data for this period.")).not.toBeInTheDocument();
  await user.click(within(error).getByRole("button", { name: "Try again" }));
  await shownTotal(headerAmount);
  expect(read.mock.calls).toEqual([[get()], [get()]]);
});

it("withdraws a cached selected period after refusal and only restores it after a successful Retry", async () => {
  const { read, queryClient, show, user } = setup();
  show();
  await shownTotal(headerAmount);
  read.mockResolvedValueOnce(response(weekly));
  await select(user, "Spending period", "Last 3 months");
  await shownTotal("$30,50");

  read.mockResolvedValueOnce(decline());
  await act(async () => { await queryClient.invalidateQueries({ queryKey: reportKeys.spendingTrend(params(weeks)), exact: true }); });
  const error = await screen.findByRole("alert");
  expect(error).toHaveTextContent("We couldn't fetch this report.");
  expect(screen.queryByText(privateDiagnostic)).not.toBeInTheDocument();
  expect(screen.queryByText("$30,50")).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Spending period" })).toHaveTextContent("Last 3 months");

  const pending = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(pending.promise);
  await user.click(within(error).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(read.mock.calls).toEqual([[get()], [get(weeks)], [get(weeks)], [get(weeks)]]));
  expect(screen.queryByText("$30,50")).not.toBeInTheDocument();
  await act(async () => pending.resolve(response(report(weeks, "25.75", [
    { date: "2025-12-29", current: money("25.75"), previous: money("0.00") },
  ], "0.00"))));
  await shownTotal("$25,75");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
