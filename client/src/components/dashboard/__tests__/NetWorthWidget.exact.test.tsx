/** @vitest-environment jsdom */
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CSSProperties, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import NetWorthWidget from "../NetWorthWidget";

vi.mock("recharts", async () => {
  const { createContext, useContext } = await import("react");
  type ChartPoint = { date: string; value: number };
  type Item = { payload: ChartPoint; dataKey: string };
  type Formatter = (value: number, name: string, item: Item, index: number, items: Item[]) => ReactNode;
  const Points = createContext<ChartPoint[]>([]);
  return {
    Area: () => null, XAxis: () => null, YAxis: () => null,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <>{children}</>,
    AreaChart: ({ data, children }: { data: ChartPoint[]; children: ReactNode }) => (
      <Points.Provider value={data}><svg>{children}</svg></Points.Provider>
    ),
    Tooltip: ({ formatter, contentStyle, wrapperStyle }: {
      formatter: Formatter; contentStyle?: CSSProperties; wrapperStyle?: CSSProperties;
    }) => {
      const point = useContext(Points)[0];
      if (!point || !Number.isFinite(point.value)) return null;
      const item = { payload: point, dataKey: "value" };
      const formatted = formatter(point.value, "value", item, 0, [item]);
      return (
        <g style={wrapperStyle}>
          <text role="tooltip" aria-label={point.date} style={contentStyle}>
            {Array.isArray(formatted) ? formatted[0] : formatted}
          </text>
        </g>
      );
    },
  };
});

const identity = { subject: "net-worth-viewer", household: "net-worth-household" };
const timezone = "Africa/Lusaka";
const endpoint = "/api/reports/net-worth";
const range = { from: "2026-01-01", to: "2026-12-31", interval: "month", baseCurrency: "USD" } as const;
const shownHeader = "$90.071.992.547.409,93";
const shownFirstPoint = "$90.071.992.547.409,91";
const privateDiagnostic = "Private net worth report diagnostic";
const money = (amount: string, currency = "USD") => ({ amount, currency });
const response = (data: unknown) => Response.json({ success: true, data });

function report(first: string, latest: string): ReportsNetWorthResponse {
  const inDebt = latest.startsWith("-");
  return {
    range,
    latest: {
      date: "2026-03-01", netWorth: money(latest),
      assets: money(inDebt ? "0.00" : latest), liabilities: money(inDebt ? latest.slice(1) : "0.00"),
    },
    series: [{ id: "Net Worth", data: [{ x: "2026-01-01", y: money(first) }, { x: "2026-03-01", y: money(latest) }] }],
    historyCoverage: "snapshots",
  };
}

const confirmed = report("90071992547409.91", "90071992547409.93");
let client: QueryClient | undefined;
let previousOnline: boolean;
let rootClassName: string;

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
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
  onlineManager.setOnline(previousOnline);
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
    if (url.pathname === endpoint && method === "GET") {
      const headers = new Headers(init?.headers);
      return read({ ...Object.fromEntries(url.searchParams), method,
        subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") });
    }
    if (url.pathname === "/api/settings/display" && method === "GET") {
      return response({ settings: { userId: identity.subject, theme: "light", currency: "ZMW", numberFormat: "EU", timezone } });
    }
    throw new Error(`Unexpected test request ${method} ${url.pathname}`);
  });
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider>
        <div className="h-[350px] overflow-hidden"><NetWorthWidget /></div>
      </SettingsProvider>
    </QueryClientProvider>,
  );
  return { read, show, user: userEvent.setup() };
}

const request = { from: range.from, to: range.to, interval: "month", timezone, method: "GET", ...identity };

it("keeps exact USD cents in the header and historical tooltip with the viewer's EU format", async () => {
  const { read, show } = setup();
  show();
  expect(await screen.findByText(shownHeader)).toBeInTheDocument();
  expect(screen.getByRole("tooltip", { name: "Jan" })).toHaveTextContent(shownFirstPoint);
  expect(read.mock.calls).toEqual([[request]]);
});

it("puts the exact value, valuation notices, and chart in the card's keyboard-scrollable details", async () => {
  const { read, show, user } = setup();
  read.mockResolvedValueOnce(response({
    ...confirmed, historyCoverage: "current_only", incomplete: true, omittedValuations: ["holdings"],
    series: [{ id: "Net Worth", data: [{ x: confirmed.latest.date, y: confirmed.latest.netWorth }] }],
  }));
  show();
  const details = await screen.findByRole("region", { name: "Net worth details" });
  expect(details.parentElement).toHaveClass("h-full", "min-h-0", "flex", "flex-col");
  expect(details).toHaveClass("flex-1", "min-h-0", "overflow-y-auto");
  const amount = await within(details).findByText(shownHeader, { selector: "div" });
  expect(amount).toHaveClass("[overflow-wrap:anywhere]");
  expect(within(details).getByText(/No snapshot history is recorded/)).toBeInTheDocument();
  expect(within(details).getByRole("status")).toHaveTextContent("this total leaves them out");
  const tooltip = within(details).getByRole("tooltip", { name: "Mar" });
  expect(tooltip).toHaveTextContent(shownHeader);
  expect(tooltip).toHaveStyle({ whiteSpace: "normal", overflowWrap: "anywhere" });
  expect(tooltip.parentElement).toHaveStyle({ maxWidth: "100%" });
  screen.getByRole("button", { name: "Refresh data" }).focus();
  await user.tab();
  expect(details).toHaveFocus();
});

it.each([
  { first: "250.00", latest: "0.00", label: "$0,00", change: "-100.0%" },
  { first: "-100.00", latest: "-50.00", label: "-$50,00", change: "+50.0%" },
  { first: "0.00", latest: "80.00", label: "$80,00", change: null },
  { first: "1000.00", latest: "999.99", label: "$999,99", change: "−<0.1%" },
  { first: "1000.00", latest: "1000.01", label: "$1.000,01", change: "+<0.1%" },
  { first: "1000.00", latest: "999.00", label: "$999,00", change: "-0.1%" },
  { first: "1000.00", latest: "1000.00", label: "$1.000,00", change: "+0.0%" },
])("reports the change from $first to $latest only with a nonzero starting balance", async ({ first, latest, label, change }) => {
  const { read, show } = setup();
  read.mockResolvedValueOnce(response(report(first, latest)));
  show();
  const details = await screen.findByRole("region", { name: "Net worth details" });
  expect(await within(details).findByText(label, { selector: "div" })).toBeInTheDocument();
  if (change) {
    const directionClass = change.startsWith("+") ? "text-emerald-600" : "text-rose-600";
    expect(screen.getByText(change)).toHaveClass(directionClass);
  } else {
    expect(screen.queryByText(/%$/)).not.toBeInTheDocument();
  }
});

it("waits for the first signed read while offline and shows a confirmed zero on reconnect", async () => {
  // At this instant it is already 2026 in the household's calendar.
  vi.setSystemTime(new Date("2025-12-31T22:30:00Z"));
  const { read, show } = setup();
  const zero = report("0.00", "0.00");
  read.mockResolvedValueOnce(response({
    ...zero, latest: { ...zero.latest, date: range.from }, historyCoverage: "current_only",
    series: [{ id: "Net Worth", data: [{ x: range.from, y: money("0.00") }] }],
  }));
  onlineManager.setOnline(false);
  show();
  expect(screen.getByRole("status")).toHaveTextContent("Connect to the internet to load net worth.");
  expect(screen.queryByText("$0,00")).not.toBeInTheDocument();
  expect(read).not.toHaveBeenCalled();

  act(() => onlineManager.setOnline(true));
  expect(await screen.findAllByText("$0,00")).toHaveLength(2);
  expect(screen.getByText("No snapshot history is recorded yet: this is today's value.")).toBeInTheDocument();
  expect(screen.queryByText(/%$/)).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([[request]]);
});

it.each([
  { problem: "missing latest", body: { ...confirmed, latest: null } },
  { problem: "malformed amount", body: { ...confirmed, latest: { ...confirmed.latest, netWorth: money("12x") } } },
  { problem: "wrong range", body: { ...confirmed, range: { ...range, from: "2025-01-01" } } },
  { problem: "wrong interval", body: { ...confirmed, range: { ...range, interval: "day" } } },
  { problem: "latest currency mismatch", body: { ...confirmed, range: { ...range, baseCurrency: "ZMW" } } },
  { problem: "contradictory latest balance", body: { ...confirmed, latest: { ...confirmed.latest, netWorth: money("50.00") } } },
  { problem: "mixed history units", body: { ...confirmed, series: [{ id: "Net Worth", data: [
    { x: "2026-01-01", y: money("2.00", "ZMW") }, confirmed.series[0].data[1],
  ] }] } },
  { problem: "impossible history date", body: { ...confirmed, series: [{ id: "Net Worth", data: [
    { x: "2026-02-30", y: money("2.00") }, confirmed.series[0].data[1],
  ] }] } },
])("withholds $problem and retries the same report", async ({ body }) => {
  const { read, show, user } = setup();
  read.mockResolvedValueOnce(response(body));
  show();
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load net worth");
  expect(screen.queryByText(shownHeader)).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(screen.queryByText(/[$K]0[,.]00/)).not.toBeInTheDocument();

  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await screen.findByText(shownHeader)).toBeInTheDocument();
  expect(read.mock.calls).toEqual([[request], [request]]);
});

it("withdraws a previously confirmed total after an access refusal and keeps it hidden during Retry", async () => {
  const { read, show, user } = setup();
  show();
  expect(await screen.findByText(shownHeader)).toBeInTheDocument();
  read.mockResolvedValueOnce(Response.json({ success: false, error: { message: privateDiagnostic } }, { status: 403 }));
  await user.click(screen.getByRole("button", { name: "Refresh data" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Failed to fetch your net worth data.");
  expect(screen.queryByText(privateDiagnostic)).not.toBeInTheDocument();
  expect(screen.queryByText(shownHeader)).not.toBeInTheDocument();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  const retry = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(retry.promise);
  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Loading net worth…");
  expect(screen.queryByText(shownHeader)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  await act(async () => retry.resolve(response(report("40.00", "45.00"))));
  expect(await screen.findByText("$45,00")).toBeInTheDocument();
  expect(read.mock.calls).toEqual([[request], [request], [request]]);
});
