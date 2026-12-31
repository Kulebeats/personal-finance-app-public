import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
const privateDetail = "Private annual report details";
const response = (data: unknown) => Response.json({ success: true, data });
const refusal = (status: number, code: string) => Response.json({
  success: false, error: { code, message: diagnostic, details: { source: privateDetail } },
}, { status });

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
const comparison = (incomeChangePct: number, netSavingsChangePct = 0): ReportsAnnualResponse["comparison"] => ({
  incomeChangePct, expensesChangePct: 0, savingsContributionsChangePct: 91,
  netSavingsChangePct, debtPaidChangePct: 0, netWorthChangePct: 0,
  previousRange: { from: "2025-01-01", to: "2025-05-17" },
});
let client: QueryClient | undefined;
let rootClassName: string;
let previousOnline: boolean;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-05-17T12:00:00Z"));
  setHouseholdCalendarTimeZone(period.timezone);
  rootClassName = document.documentElement.className;
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
});

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(previousOnline);
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  document.documentElement.className = rootClassName;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(timezone = period.timezone) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  const settings = { userId: "synthetic-viewer", currency: "ZMW", numberFormat: "EU", timezone };
  const annual = vi.fn(async (_method: string, _url: string) => response(confirmed));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/reports/annual") return annual(method, url.pathname + url.search);
    if (method === "GET" && url.pathname === "/api/settings/display") {
      return response({ settings });
    }
    throw new Error(`Unexpected test request ${method} ${url.pathname}`);
  }));
  const show = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><AnnualSummaryWidget /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { annual, queryClient, settings, show, user: userEvent.setup() };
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
  expect(screen.queryByText("Net Savings")).not.toBeInTheDocument();
  await act(async () => pending.resolve(response(report("90071992547409.93", "90071992547409.94", "-0.01", "0.05"))));

  expect(await screen.findByText("$90.071.992.547.409,93", { exact: true })).toBeInTheDocument();
  expect(metric("Income").getByText("$90.071.992.547.409,93", { exact: true })).toBeInTheDocument();
  expect(metric("Expenses").getByText("$90.071.992.547.409,94", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").getByText("-$0,01", { exact: true })).toBeInTheDocument();
  expect(screen.getAllByText("-$0,01", { exact: true })).toHaveLength(1);
  expect(screen.queryByText(/^(Saved|Net Position)$/)).not.toBeInTheDocument();
  expect(screen.queryByText("$0,05", { exact: true })).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get]);
});

it("shows genuine zero totals as money rather than an unavailable report", async () => {
  const { annual, show } = setup();
  annual.mockResolvedValueOnce(response({
    ...report("0.00", "0.00", "0.00", "14.25"),
    comparison: { ...comparison(0), noBasis: ["netSavings"] },
  }));
  show();

  await waitFor(() => expect(metric("Income").getByText("$0,00", { exact: true })).toBeInTheDocument());
  expect(metric("Expenses").getByText("$0,00", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").getByText("+$0,00", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").queryByText(/%$/)).not.toBeInTheDocument();
  expect(screen.queryByText("$14,25", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each([
  ["missing", undefined],
  ["invalid", money("0.001", "ZMW")],
] as const)("renders the confirmed net savings when the legacy savings value is %s", async (_case, oldAmount) => {
  const { annual, show } = setup();
  annual.mockResolvedValueOnce(response({ ...confirmed, totals: { ...confirmed.totals, savingsContributions: oldAmount } }));
  show();

  expect(await screen.findByText("+$25,25", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").getByText("+$25,25", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get]);
});

it("waits for the first annual read offline and shows confirmed zero in the household's new year", async () => {
  vi.setSystemTime(new Date("2026-12-31T22:30:00Z"));
  const displayZone = "America/Los_Angeles";
  const { annual, queryClient, settings, show } = setup(displayZone);
  queryClient.setQueryData(["displaySettings"], settings);
  annual.mockResolvedValueOnce(response({ ...report("0.00", "0.00", "0.00"), year: 2027, compareYear: 2026, monthsInRange: 1 }));
  onlineManager.setOnline(false);
  show();

  const newYearKey = reportKeys.annual({ year: 2027, compareYear: 2026, timezone: displayZone });
  await waitFor(() => expect(queryClient.getQueryState(newYearKey)?.fetchStatus).toBe("paused"));
  expect(screen.getByRole("status")).toHaveTextContent("Connect to the internet to load annual data.");
  expect(annual).not.toHaveBeenCalled();
  expect(screen.queryByText("Net Savings")).not.toBeInTheDocument();
  expect(screen.queryByText("$0,00", { exact: true })).not.toBeInTheDocument();

  act(() => onlineManager.setOnline(true));
  expect(await screen.findByRole("heading", { name: "2027 Summary" })).toBeInTheDocument();
  expect(screen.getAllByText("$0,00", { exact: true })).toHaveLength(2);
  expect(metric("Net Savings").getByText("+$0,00", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([["GET", "/api/reports/annual?year=2027&compareYear=2026&timezone=America%2FLos_Angeles"]]);
});

it("labels a paused and then active refresh while retaining confirmed annual figures", async () => {
  const { annual, queryClient, show } = setup();
  show();
  expect(await screen.findByText("$125,25", { exact: true })).toBeInTheDocument();

  const fresh = Promise.withResolvers<Response>();
  annual.mockReturnValueOnce(fresh.promise);
  act(() => {
    onlineManager.setOnline(false);
    void queryClient.refetchQueries({ queryKey: key, exact: true });
  });
  expect(await screen.findByRole("status")).toHaveTextContent("Offline. Showing last saved annual data.");
  expect(queryClient.getQueryState(key)?.fetchStatus).toBe("paused");
  expect(metric("Net Savings").getByText("+$25,25", { exact: true })).toBeVisible();
  expect(annual.mock.calls).toEqual([get]);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Refreshing annual data…"));
  expect(metric("Income").getByText("$125,25", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get, get]);

  await act(async () => fresh.resolve(response(report("136.00", "100.00", "36.00"))));
  expect(await screen.findByText("$136,00", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it.each([
  { problem: "missing totals", body: { ...confirmed, totals: undefined } },
  { problem: "missing net savings", body: { ...confirmed, totals: { ...confirmed.totals, netSavings: undefined } } },
  { problem: "invalid amount", body: { ...confirmed, totals: { ...confirmed.totals, expenses: money("100x") } } },
  { problem: "mixed currencies", body: { ...confirmed, totals: {
    ...confirmed.totals, netSavings: money("25.25", "ZMW"),
  } } },
  { problem: "invalid base currency", body: { ...confirmed, baseCurrency: "usd", totals: {
    ...confirmed.totals, income: money("125.25", "usd"), expenses: money("100.00", "usd"), netSavings: money("25.25", "usd"),
  } } },
  ...(["income", "expenses", "netSavings"] as const).map((field) => ({
    problem: `sub-cent ${field}`,
    body: { ...confirmed, totals: { ...confirmed.totals, [field]: money("-0.001") } },
  })),
])("withholds $problem and recovers with another annual GET", async ({ body }) => {
  const { annual, show, user } = setup();
  annual.mockResolvedValueOnce(response(body));
  show();

  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load annual summary");
  expect(screen.queryByText("Net Savings")).not.toBeInTheDocument();
  expect(screen.queryByText("Income", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText(/\$0[,.]00/)).not.toBeInTheDocument();
  await user.click(retry());

  expect(await screen.findByText("$125,25", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").getByText("+$25,25", { exact: true })).toBeInTheDocument();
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
  expect(container).not.toHaveTextContent(/\$125,25|\$25,25|Net Savings/);

  annual.mockResolvedValueOnce(response(report("142.67", "100.00", "42.67")));
  await user.click(retry());
  expect(await screen.findByText("$142,67", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").getByText("+$42,67", { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get, get, get]);
});

it("keeps declined figures and comparisons hidden through paused, failed and successful same-year retries", async () => {
  const { annual, queryClient, show, user } = setup();
  const warm = { ...confirmed, comparison: comparison(37.5, 12.5) };
  const firstRefresh = Promise.withResolvers<Response>();
  const failedRetry = Promise.withResolvers<Response>();
  const recovered = Promise.withResolvers<Response>();
  annual.mockResolvedValueOnce(response(warm)).mockReturnValueOnce(firstRefresh.promise)
    .mockReturnValueOnce(failedRetry.promise).mockReturnValueOnce(recovered.promise);
  const { container } = show();
  expect(await screen.findByText("$125,25", { exact: true })).toBeVisible();
  expect(screen.getByText("+38%", { exact: true })).toBeVisible();
  expect(metric("Net Savings").getByText("+13%", { exact: true })).toBeVisible();
  expect(screen.queryByText("+91%", { exact: true })).not.toBeInTheDocument();
  expect(screen.getByText(/^Changes compare with/)).toBeVisible();

  const expectWithheld = () => {
    expect(container).not.toHaveTextContent(/\$125,25|\$25,25|Net Savings|\+38%|\+13%|Changes compare with/);
    expect(container).not.toHaveTextContent(diagnostic);
    expect(container).not.toHaveTextContent(privateDetail);
  };
  const expectNoActiveRetry = () => {
    const button = screen.queryByRole("button", { name: "Try again" });
    if (button) expect(button).toBeDisabled();
  };

  act(() => { void queryClient.refetchQueries({ queryKey: key, exact: true }); });
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Refreshing annual data…"));
  expect(screen.getByText("+38%", { exact: true })).toBeVisible();
  await act(async () => firstRefresh.resolve(refusal(403, "FORBIDDEN")));
  expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission to do this in this household.");
  expect(queryClient.getQueryData(key)).toEqual(warm);
  expectWithheld();

  act(() => onlineManager.setOnline(false));
  await user.click(retry());
  await waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("paused"));
  expect(await screen.findByText("Connect to the internet to retry annual data.")).toBeVisible();
  expectNoActiveRetry();
  expectWithheld();
  expect(annual.mock.calls).toEqual([get, get]);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(annual.mock.calls).toEqual([get, get, get]));
  expect(await screen.findByText("Retrying annual data…")).toBeVisible();
  expectNoActiveRetry();
  expectWithheld();
  await act(async () => failedRetry.resolve(refusal(422, "MISSING_FX_RATE")));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("An exchange rate this needs isn't available yet."));
  expectWithheld();

  await user.click(retry());
  await waitFor(() => expect(annual.mock.calls).toEqual([get, get, get, get]));
  expectNoActiveRetry();
  expectWithheld();
  await act(async () => recovered.resolve(response({ ...report("142.67", "100.00", "42.67"), comparison: comparison(-15) })));
  expect(await screen.findByText("$142,67", { exact: true })).toBeInTheDocument();
  expect(metric("Net Savings").getByText("+$42,67", { exact: true })).toBeVisible();
  expect(metric("Net Savings").getByText("0%", { exact: true })).toBeVisible();
  expect(screen.getByText("-15%", { exact: true })).toBeVisible();
  expect(screen.queryByText("+38%", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annual.mock.calls).toEqual([get, get, get, get]);
});
