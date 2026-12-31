/** @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import type { ReportsAnnualResponse } from "@shared/reports";
import { reportKeys } from "@/hooks/use-reports";
import { protectedFetch } from "@/lib/protected-fetch";
import AnnualSummaryWidget from "../AnnualSummaryWidget";

const settings = vi.hoisted(() => ({ year: 2026 }));
vi.mock("wouter", async importOriginal => ({
  ...(await importOriginal<typeof import("wouter")>()),
  useSearch: () => "year=" + settings.year,
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ timezone: "Africa/Lusaka" }),
  useFormatters: () => ({ formatCurrency: (amount: number | string) => "ZMW " + new Decimal(amount).toFixed(2) }),
}));
vi.mock("@/lib/mockReportsData", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/mockReportsData")>()),
  USE_MOCK_DATA: false,
}));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));

const fetchReport = vi.mocked(protectedFetch);
const clients: QueryClient[] = [];
const privateMessage = "Private annual amount inside an error message";
const privateDetail = "Private annual amount inside an error detail";
const money = (amount: number) => ({ amount: amount.toFixed(2), currency: "ZMW" });
const zero = money(0);
const success = (data: unknown) => Response.json({ success: true, data });
const refusal = (status: number, code: string) => Response.json({
  success: false,
  error: { code, message: privateMessage, details: { source: privateDetail } },
}, { status });

function annual(monthsInRange: number, monthlyIncome: number[], incomeChangePct: number): ReportsAnnualResponse {
  const year = settings.year;
  const income = money(monthlyIncome.reduce((sum, amount) => sum + amount, 0));
  return {
    year, compareYear: year - 1, baseCurrency: "ZMW", monthsInRange,
    totals: {
      income, expenses: zero, savingsContributions: zero, netSavings: income, debtPaid: zero, netWorth: zero,
      savingsRate: 0, netSavingsRate: 0, totalNetWorthChange: zero, avgMonthlyNetWorthChange: zero,
    },
    comparison: {
      incomeChangePct, expensesChangePct: 0, savingsContributionsChangePct: 0,
      netSavingsChangePct: 0, debtPaidChangePct: 0, netWorthChangePct: 0,
    },
    monthly: Array.from({ length: 12 }, (_, monthIndex) => {
      const periodStart = year + "-" + String(monthIndex + 1).padStart(2, "0") + "-01";
      const monthIncome = money(monthlyIncome[monthIndex] ?? 0);
      return {
        month: periodStart, periodStart, monthIndex, income: monthIncome, expenses: zero, savingsContributions: zero,
        netSavings: monthIncome, savingsRate: 0, netSavingsRate: 0, debtPaid: zero, netWorthChange: zero,
      };
    }),
    cumulativeSeries: [],
    breakdown: { income: [], expenses: [], savingsContributions: [] },
  };
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return { client, ...render(<QueryClientProvider client={client}><AnnualSummaryWidget /></QueryClientProvider>) };
}

async function incomeDetails() {
  return (await screen.findByText("Total Income")).parentElement!;
}

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  onlineManager.setOnline(true);
  settings.year = 2026;
  fetchReport.mockReset();
});

it("shows no change for a figure last year has nothing to compare with", async () => {
  const report = annual(4, [120, 360, 480, 240], 0);
  fetchReport.mockResolvedValueOnce(success({ ...report, comparison: {
    ...report.comparison, expensesChangePct: -20,
    noBasis: ["income", "savingsContributions", "netSavings", "debtPaid", "netWorth"],
  } }));

  mount();
  expect(within(await incomeDetails()).getByRole("heading", { name: "ZMW 1200.00" })).toBeInTheDocument();
  expect(screen.getAllByText(/%$/).map((badge) => badge.textContent)).toEqual(["-20.0%"]);
});

it("withholds warm summary values, badges and sparklines through a same-key refusal and retries", async () => {
  const initial = annual(4, [120, 360, 480, 240], 37.5);
  const latest = annual(5, [30, 80, 180, 35, 275], -15);
  const denied = Promise.withResolvers<Response>();
  const failedRetry = Promise.withResolvers<Response>();
  const recovered = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(initial))
    .mockReturnValueOnce(denied.promise)
    .mockReturnValueOnce(failedRetry.promise)
    .mockReturnValueOnce(recovered.promise);

  const { client, container } = mount();
  const user = userEvent.setup();
  const queryKey = reportKeys.annual({ year: 2026, compareYear: 2025, timezone: "Africa/Lusaka" });
  const initialIncome = await incomeDetails();
  expect(within(initialIncome).getByRole("heading", { name: "ZMW 1200.00" })).toBeInTheDocument();
  expect(screen.getByText("Avg ZMW 300.00 / mo")).toBeInTheDocument();
  expect(screen.getByText("+37.5%")).toBeInTheDocument();
  const originalLine = initialIncome.querySelector("svg polyline");
  expect(originalLine).toBeInTheDocument();
  const originalPoints = originalLine?.getAttribute("points");
  expect(originalPoints).toBeTruthy();

  function expectWithheld() {
    expect(screen.queryAllByRole("heading", { name: "ZMW 1200.00" })).toHaveLength(0);
    expect(screen.queryAllByRole("heading", { name: "ZMW 0.00" })).toHaveLength(0);
    expect(screen.queryByText("Avg ZMW 300.00 / mo")).not.toBeInTheDocument();
    expect(screen.queryAllByText(/^Avg ZMW/)).toHaveLength(0);
    expect(screen.queryByText("+37.5%")).not.toBeInTheDocument();
    expect(container.querySelector("svg polyline")).toBeNull();
  }

  act(() => onlineManager.setOnline(false));
  act(() => { void client.refetchQueries({ queryKey, exact: true }); });
  await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("paused"));
  await waitFor(expectWithheld);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching"));
  expectWithheld();
  await act(async () => denied.resolve(refusal(403, "FORBIDDEN")));
  expect(await screen.findByText("You don't have permission to do this in this household.")).toBeInTheDocument();
  expect(container).not.toHaveTextContent(privateMessage);
  expect(container).not.toHaveTextContent(privateDetail);
  expect(client.getQueryData(queryKey)).toEqual(initial);
  expectWithheld();

  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(3));
  expectWithheld();
  await act(async () => failedRetry.resolve(refusal(422, "MISSING_FX_RATE")));
  expect(await screen.findByText("An exchange rate this needs isn't available yet. If it converts into your household's currency, an owner or admin can add it in Settings, under Household.")).toBeInTheDocument();
  expect(container).not.toHaveTextContent(privateMessage);
  expect(container).not.toHaveTextContent(privateDetail);
  expectWithheld();

  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(4));
  expectWithheld();
  await act(async () => recovered.resolve(success(latest)));
  const latestIncome = await incomeDetails();
  expect(within(latestIncome).getByRole("heading", { name: "ZMW 600.00" })).toBeInTheDocument();
  expect(screen.getByText("Avg ZMW 120.00 / mo")).toBeInTheDocument();
  expect(screen.getByText("-15.0%")).toBeInTheDocument();
  const recoveredLine = latestIncome.querySelector("svg polyline");
  expect(recoveredLine).toBeInTheDocument();
  expect(recoveredLine?.getAttribute("points")).not.toBe(originalPoints);
  expect(screen.queryByText("+37.5%")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  const urls = fetchReport.mock.calls.map(([input]) => String(input));
  expect(urls).toHaveLength(4);
  expect(urls).toEqual([urls[0], urls[0], urls[0], urls[0]]);
  const url = new URL(urls[0], "https://example.test");
  expect(url.pathname).toBe("/api/reports/annual");
  expect(Object.fromEntries(url.searchParams)).toEqual({ year: "2026", compareYear: "2025", timezone: "Africa/Lusaka" });
});

it("renders genuine zeros from a successful future year with the server's one-month divisor", async () => {
  settings.year = 2027;
  fetchReport.mockResolvedValueOnce(success(annual(1, [], 0)));
  mount();

  expect(await screen.findAllByRole("heading", { name: "ZMW 0.00" })).toHaveLength(5);
  expect(screen.getAllByText("Avg ZMW 0.00 / mo")).toHaveLength(3);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(String(fetchReport.mock.calls[0]?.[0])).toContain("year=2027&compareYear=2026");
});

function annualWithNetWorth() {
  const report = annual(9, [120, 360, 480, 240], 37.5);
  return {
    ...report,
    totals: { ...report.totals, netWorth: money(205), totalNetWorthChange: money(135) },
  };
}

it("plots only contiguous verified net-worth changes, preserving a genuine zero", async () => {
  const report = annualWithNetWorth();
  const changes = [null, null, null, 0, -30, null, null, 50, 15, null, null, null];
  fetchReport.mockResolvedValueOnce(success({
    ...report,
    monthly: report.monthly.filter(({ monthIndex }) => monthIndex !== 5).map((entry) => {
      const change = changes[entry.monthIndex];
      return { ...entry, capturedNetWorthChange: change == null ? null : money(change) };
    }),
  }));
  mount();

  const netWorth = await screen.findByRole("heading", { name: "ZMW 205.00" });
  expect(screen.getByText("Latest value")).toBeInTheDocument();
  const points = Array.from(netWorth.parentElement!.querySelectorAll("polyline"), (line) =>
    line.getAttribute("points")!.split(" ").map((point) => point.split(",").map(Number)));
  expect(points.map((line) => line.length)).toEqual([2, 2]);
  const expected = [[3, 15], [4, 24], [7, 0], [8, 10.5]];
  points.flat().forEach(([x, y], index) => {
    expect(x).toBeCloseTo(expected[index][0] * 80 / 11);
    expect(y).toBeCloseTo(expected[index][1]);
  });
  expect(netWorth.parentElement!.querySelector("circle")).toBeNull();
  const cashflow = within(await incomeDetails()).getByRole("heading", { name: "ZMW 1200.00" });
  expect(cashflow.parentElement!.querySelectorAll("polyline")).toHaveLength(1);
  expect(screen.getByText("Avg ZMW 133.33 / mo")).toBeInTheDocument();
});

it("shows an isolated verified zero without filling neighboring missing months", async () => {
  const report = annualWithNetWorth();
  fetchReport.mockResolvedValueOnce(success({
    ...report,
    monthly: report.monthly.map((entry, index) => ({
      ...entry, capturedNetWorthChange: index === 3 ? zero : null,
    })),
  }));
  mount();

  const netWorth = await screen.findByRole("heading", { name: "ZMW 205.00" });
  const points = netWorth.parentElement!.querySelectorAll("circle");
  expect(points).toHaveLength(1);
  expect(Number(points[0].getAttribute("cx"))).toBeCloseTo(3 * 80 / 11);
  expect(netWorth.parentElement!.querySelector("polyline")).toBeNull();
});

it("keeps totals and cashflow when an older server sends no captured net-worth changes", async () => {
  const report = annualWithNetWorth();
  fetchReport.mockResolvedValueOnce(success(report));
  mount();

  const netWorth = await screen.findByRole("heading", { name: "ZMW 205.00" });
  expect(netWorth.parentElement!.querySelector("polyline, circle")).toBeNull();
  expect(screen.getByText("Latest value")).toBeInTheDocument();
  const cashflow = within(await incomeDetails()).getByRole("heading", { name: "ZMW 1200.00" });
  expect(cashflow.parentElement!.querySelectorAll("polyline")).toHaveLength(1);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each([
  [{ status: "recorded", asOf: "2026-09-28", value: money(180), change: { from: "2026-08-31", amount: money(-20) } }, "ZMW 180.00", "ZMW -20.00 since 31 Aug 2026"],
  [{ status: "recorded", asOf: "2026-09-28", value: money(180), change: null }, "ZMW 180.00", "As of 28 Sept 2026"],
  [{ status: "live", asOf: "2026-09-29", value: money(180), change: null }, "ZMW 180.00", "Today's value. No history available yet"],
  [{ status: "not_recorded", asOf: null, value: null, change: null }, "Not available", "No net worth history available for 2026"],
  [{ status: "incomplete", asOf: null, value: null, change: null }, "Not available", "Some assets couldn't be valued"],
])("shows the year's own net worth, never the older total: %o", async (netWorthInYear, value, subtitle) => {
  fetchReport.mockResolvedValueOnce(success({ ...annualWithNetWorth(), netWorthInYear }));
  mount();

  expect(await screen.findByRole("heading", { name: value })).toBeInTheDocument();
  expect(screen.getByText(subtitle)).toBeInTheDocument();
  expect(screen.queryByText("ZMW 205.00")).not.toBeInTheDocument();
  expect(screen.queryByText(/135\.00/)).not.toBeInTheDocument();
});

it("withholds the summary if a response omits the elapsed-month divisor", async () => {
  fetchReport.mockResolvedValueOnce(success({ ...annual(4, [1200], 37.5), monthsInRange: undefined }));
  const { container } = mount();

  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load annual summary");
  expect(screen.queryAllByRole("heading", { name: "ZMW 1200.00" })).toHaveLength(0);
  expect(screen.queryByText("Avg ZMW 100.00 / mo")).not.toBeInTheDocument();
  expect(container.querySelector("svg polyline")).toBeNull();
});
