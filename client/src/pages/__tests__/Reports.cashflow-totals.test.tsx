/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import type { ReportsCashflowResponse, ReportsSpendingBreakdownResponse } from "@shared/reports";
import type { ChartConfig } from "@/components/ui/chart";
import { reportKeys } from "@/hooks/use-reports";
import { protectedFetch } from "@/lib/protected-fetch";
import Reports from "@/pages/Reports";

vi.mock("wouter", async importOriginal => ({
  ...(await importOriginal<typeof import("wouter")>()),
  useSearch: () => "year=2026",
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ timezone: "Africa/Lusaka" }),
}));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/reports/AnnualDashboard", () => ({ default: () => null }));
vi.mock("@/components/reports/WidgetGalleryModal", () => ({ WidgetGalleryModal: () => null }));
vi.mock("@/components/reports/WidgetOnboardingModal", () => ({ WidgetOnboardingModal: () => null }));
vi.mock("@/hooks/use-report-widget-preferences", () => ({
  useWidgetOnboarding: () => ({ hasCompletedSetup: true, isLoading: false }),
}));
vi.mock("@/hooks/use-drilldown", () => ({ useDrillDown: () => ({ drillDown: vi.fn() }) }));
vi.mock("@/features/reports/components/MerchantsFilters", () => ({ MerchantsFilters: () => null }));
vi.mock("@/features/reports/hooks/useMerchantFilters", () => ({ useMerchantFilters: () => ({}) }));
vi.mock("@/features/reports/components/MerchantsSection", () => ({ MerchantsSection: () => null }));
vi.mock("@/components/ui/chart", async importOriginal => ({
  ...(await importOriginal<typeof import("@/components/ui/chart")>()),
  // Expose the real chart's labels without depending on SVG layout in jsdom.
  ChartContainer: ({ config }: { config: ChartConfig }) => <>{Object.values(config).map(item => item.label)}</>,
}));

const fetchReport = vi.mocked(protectedFetch);
const range = { from: "2026-01-01", to: "2026-12-31" };
const cashflowParams = { ...range, interval: "month", timezone: "Africa/Lusaka" } as const;
const cashflowKey = reportKeys.cashflow(cashflowParams);
const cashflowPath = "/api/reports/cashflow";
const spendingPath = "/api/reports/spending/breakdown";
const currency = "USD";
const money = (amount: string) => ({ amount, currency });
const zero = money("0.00");
const warmAmounts = ["US$842.50", "US$192.50", "US$650.00", "77.2%"];
const privateMessage = "Private account and amount from the error body";
const privateDetail = "Private posting from the error details";
const category = "Visible household groceries";

const successful = (data: unknown) => Response.json({ success: true, data });
function refusal(status: number, code: string) {
  return Response.json({
    success: false,
    error: { code, message: privateMessage, details: { posting: privateDetail } },
  }, { status });
}
function cashflow(totals: ReportsCashflowResponse["totals"]): ReportsCashflowResponse {
  return {
    range: { ...range, interval: "month", baseCurrency: currency, elapsedPeriods: 1 },
    series: [],
    totals,
    elapsedTotals: { income: money("22.00"), expenses: zero, savings: money("22.00") },
  };
}
const warm = cashflow({
  income: money("842.50"),
  expenses: money("192.50"),
  savings: money("650.00"),
  savingsRate: 77.2,
  debt: money("35.00"),
});
const recovered = cashflow({ income: zero, expenses: zero, savings: zero, savingsRate: 0, debt: zero });
const spending: ReportsSpendingBreakdownResponse = {
  range: { ...range, baseCurrency: currency },
  groupBy: "categoryGroup",
  total: money("192.50"),
  items: [{
    id: "groceries",
    entityId: "groceries",
    entityType: "categoryGroup",
    label: category,
    value: money("192.50"),
    percent: 100,
  }],
};

let client: QueryClient | undefined;
afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(true);
  fetchReport.mockReset();
});

function mount(readCashflow: () => Promise<Response>) {
  fetchReport.mockImplementation((input) => {
    const { pathname } = new URL(String(input), "https://example.test");
    if (pathname === cashflowPath) return readCashflow();
    if (pathname === spendingPath) return Promise.resolve(successful(spending));
    throw new Error("Unexpected report request: " + pathname);
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = queryClient;
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <Router><Reports /></Router>
      </QueryClientProvider>,
    ),
    queryClient,
    user: userEvent.setup(),
  };
}

function cashflowRequests() {
  return fetchReport.mock.calls.filter(([input]) => String(input).startsWith(cashflowPath + "?"));
}

function expectSameCashflowRequests(count: number) {
  const requests = cashflowRequests();
  expect(requests).toHaveLength(count);
  const [initialUrl] = requests[0];
  expect(Object.fromEntries(new URL(String(initialUrl), "https://example.test").searchParams))
    .toEqual(cashflowParams);
  for (const [url, options] of requests) {
    expect(url).toBe(initialUrl);
    expect(options?.method ?? "GET").toBe("GET");
  }
}

function expectNoAmounts() {
  for (const amount of warmAmounts) expect(screen.queryByText(amount)).not.toBeInTheDocument();
  expect(screen.queryByText("US$0.00")).not.toBeInTheDocument();
  expect(screen.queryByText("0.0%")).not.toBeInTheDocument();
}

function expectSpendingChart() {
  const chart = screen.getByRole("img", { name: "Spending breakdown chart" });
  expect(within(chart).getByText(category)).toBeInTheDocument();
}

it("withdraws warm totals during pause, refresh and refusal while the Spending chart stays visible", async () => {
  const refresh = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  const recovery = Promise.withResolvers<Response>();
  const readCashflow = vi.fn<() => Promise<Response>>()
    .mockResolvedValueOnce(successful(warm))
    .mockReturnValueOnce(refresh.promise)
    .mockReturnValueOnce(retry.promise)
    .mockReturnValueOnce(recovery.promise);
  const { container, queryClient, user } = mount(readCashflow);

  expect(cashflowRequests()).toHaveLength(0);
  expect(screen.queryByText("Total Net Income")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Spending report tab" }));
  expect(await screen.findByText(warmAmounts[0])).toBeInTheDocument();
  for (const amount of warmAmounts.slice(1)) expect(screen.getByText(amount)).toBeInTheDocument();
  expect(await screen.findByText(category)).toBeInTheDocument();
  expect(screen.queryByText("US$22.00")).not.toBeInTheDocument();
  expectSpendingChart();

  act(() => onlineManager.setOnline(false));
  act(() => { void queryClient.refetchQueries({ queryKey: cashflowKey, exact: true }); });
  await waitFor(() => expect(queryClient.getQueryState(cashflowKey)?.fetchStatus).toBe("paused"));
  await waitFor(expectNoAmounts);
  expectSameCashflowRequests(1);
  expectSpendingChart();

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expectSameCashflowRequests(2));
  expectNoAmounts();
  expectSpendingChart();
  await act(async () => refresh.resolve(refusal(403, "FORBIDDEN")));
  const denied = await screen.findByRole("alert");
  expect(denied).toHaveTextContent("You don't have permission to do this in this household.");
  expect(container).not.toHaveTextContent(privateMessage);
  expect(container).not.toHaveTextContent(privateDetail);
  expect(queryClient.getQueryData(cashflowKey)).toEqual(warm);
  expectNoAmounts();
  expectSpendingChart();

  await user.click(within(denied).getByRole("button", { name: "Try again" }));
  await waitFor(() => expectSameCashflowRequests(3));
  expectNoAmounts();
  expectSpendingChart();
  await act(async () => retry.resolve(refusal(422, "MISSING_FX_RATE")));
  const unavailable = await screen.findByRole("alert");
  expect(unavailable).toHaveTextContent("An exchange rate this needs isn't available yet.");
  expect(container).not.toHaveTextContent(privateMessage);
  expect(container).not.toHaveTextContent(privateDetail);
  expectNoAmounts();
  expectSpendingChart();

  await user.click(within(unavailable).getByRole("button", { name: "Try again" }));
  await waitFor(() => expectSameCashflowRequests(4));
  expectNoAmounts();
  await act(async () => recovery.resolve(successful(recovered)));
  expect(await screen.findAllByText("US$0.00")).toHaveLength(3);
  expect(screen.getByText("0.0%")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expectSpendingChart();
  expect(fetchReport.mock.calls.filter(([url]) => String(url).startsWith(spendingPath + "?"))).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Merchants report tab" }));
  expect(screen.queryByText("Total Net Income")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Annual Dashboard report tab" }));
  expect(screen.queryByText("Total Net Income")).not.toBeInTheDocument();
  expectSameCashflowRequests(4);
});

it("uses Income's one existing chart retry for a warm refusal on the shared cashflow key", async () => {
  const readCashflow = vi.fn<() => Promise<Response>>()
    .mockResolvedValueOnce(successful(warm))
    .mockResolvedValueOnce(refusal(422, "FINANCIAL_DATA_UNAVAILABLE"))
    .mockResolvedValueOnce(successful(recovered));
  const { container, queryClient, user } = mount(readCashflow);
  await user.click(screen.getByRole("button", { name: "Income report tab" }));
  expect(await screen.findByText(warmAmounts[0])).toBeInTheDocument();

  await act(async () => { await queryClient.refetchQueries({ queryKey: cashflowKey, exact: true }); });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Failed to load report");
  expect(alert).toHaveTextContent("Some figures this needs can't be loaded right now.");
  expect(container).not.toHaveTextContent(privateMessage);
  expect(container).not.toHaveTextContent(privateDetail);
  expectNoAmounts();
  expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findAllByText("US$0.00")).toHaveLength(3);
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  expectSameCashflowRequests(3);
  expect(fetchReport).toHaveBeenCalledTimes(3);
});
