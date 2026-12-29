import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse } from "@shared/reports";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { reportKeys } from "@/hooks/use-reports";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import AnnualSummaryWidget from "../AnnualSummaryWidget";

vi.mock("@/lib/mockReportsData", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));

const period = { year: 2026, compareYear: 2025, timezone: "Africa/Lusaka" };
const reportUrl = "/api/reports/annual?year=2026&compareYear=2025&timezone=Africa%2FLusaka";
const key = reportKeys.annual(period);
const money = (amount: string, currency = "USD") => ({ amount, currency });
const diagnostic = "Private annual report diagnostic";
const response = (data: unknown) => Response.json({ success: true, data });

function report(income: string, expenses: string, netSavings: string, saved = "0.00"): ReportsAnnualResponse {
  return {
    year: period.year, compareYear: period.compareYear, baseCurrency: "USD", monthsInRange: 5,
    totals: {
      income: money(income), expenses: money(expenses), netSavings: money(netSavings), savingsContributions: money(saved),
      debtPaid: money("0.00"), netWorth: money("0.00"), totalNetWorthChange: money("0.00"),
      avgMonthlyNetWorthChange: money("0.00"), savingsRate: 0, netSavingsRate: 0,
    },
    monthly: [], cumulativeSeries: [], breakdown: { income: [], expenses: [], savingsContributions: [] },
  };
}

const confirmed = report("125.25", "100.00", "25.25");
let client: QueryClient | undefined;
let rootClassName: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-05-17T12:00:00Z"));
  setHouseholdCalendarTimeZone(period.timezone);
  rootClassName = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const annual = vi.fn(async (_method: string, _url: string) => response(confirmed));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/reports/annual") return annual(method, url.pathname + url.search);
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return response({ settings: { userId: "synthetic-viewer", currency: "ZMW", numberFormat: "EU", timezone: period.timezone } });
    }
    throw new Error(`Unexpected test request ${method} ${url.pathname}`);
  }));
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><AnnualSummaryWidget /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { annual, queryClient, show, user: userEvent.setup() };
}

function metric(label: string) {
  return within(screen.getByText(label, { exact: true }).parentElement!);
}

const get = ["GET", reportUrl];
const retry = () => within(screen.getByRole("alert")).getByRole("button", { name: "Try again" });

it("shows exact USD cents and the negative reported net in the viewer's EU format", async () => {
  const { annual, show } = setup();
  const pending = Promise.withResolvers<Response>();
  annual.mockReturnValueOnce(pending.promise);
  show();
  expect(await screen.findByText("Loading annual data...")).toBeInTheDocument();
  expect(screen.queryByText("Net Position")).not.toBeInTheDocument();
  await act(async () => pending.resolve(response(report("90071992547409.93", "90071992547409.94", "-0.01", "0.05"))));

  expect(await screen.findByText("$90.071.992.547.409,93", { exact: true })).toBeInTheDocument();
  expect(metric("Income").getByText("$90.071.992.547.409,93", { exact: true })).toBeInTheDocument();
  expect(metric("Expenses").getByText("$90.071.992.547.409,94", { exact: true })).toBeInTheDocument();
  expect(metric("Saved").getByText("$0,05", { exact: true })).toBeInTheDocument();
  expect(metric("Net Position").getByText("-$0,01", { exact: true })).toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get]);
});

it("shows genuine zero totals as money rather than an unavailable report", async () => {
  const { annual, show } = setup();
  annual.mockResolvedValueOnce(response(report("0.00", "0.00", "0.00")));
  show();

  await waitFor(() => expect(metric("Income").getByText("$0,00", { exact: true })).toBeInTheDocument());
  expect(metric("Expenses").getByText("$0,00", { exact: true })).toBeInTheDocument();
  expect(metric("Saved").getByText("$0,00", { exact: true })).toBeInTheDocument();
  expect(metric("Net Position").getByText(/^\+?\$0,00$/)).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each([
  { problem: "missing totals", body: { ...confirmed, totals: undefined } },
  { problem: "missing net savings", body: { ...confirmed, totals: { ...confirmed.totals, netSavings: undefined } } },
  { problem: "invalid amount", body: { ...confirmed, totals: { ...confirmed.totals, expenses: money("100x") } } },
  { problem: "mixed currencies", body: { ...confirmed, totals: {
    ...confirmed.totals, savingsContributions: money("0.00", "ZMW"),
  } } },
])("withholds $problem and recovers with another annual GET", async ({ body }) => {
  const { annual, show, user } = setup();
  annual.mockResolvedValueOnce(response(body));
  show();

  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load annual summary");
  expect(screen.queryByText("Net Position")).not.toBeInTheDocument();
  expect(screen.queryByText("Income", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText(/\$0[,.]00/)).not.toBeInTheDocument();
  await user.click(retry());

  expect(await screen.findByText("$125,25", { exact: true })).toBeInTheDocument();
  expect(metric("Net Position").getByText("+$25,25", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get, get]);
});

it("hides cached totals on a failed refresh and replaces them after Retry", async () => {
  const { annual, queryClient, show, user } = setup();
  const { container } = show();
  expect(await screen.findByText("$125,25", { exact: true })).toBeInTheDocument();
  annual.mockResolvedValueOnce(Response.json({ success: false, error: { message: diagnostic } }, { status: 503 }));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: key, exact: true }); });

  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load annual summary");
  expect(queryClient.getQueryData(key)).toEqual(confirmed);
  expect(container).not.toHaveTextContent(diagnostic);
  expect(container).not.toHaveTextContent(/\$125,25|\$25,25|Net Position/);

  annual.mockResolvedValueOnce(response(report("142.67", "100.00", "42.67")));
  await user.click(retry());
  expect(await screen.findByText("$142,67", { exact: true })).toBeInTheDocument();
  expect(metric("Net Position").getByText("+$42,67", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get, get, get]);
});
