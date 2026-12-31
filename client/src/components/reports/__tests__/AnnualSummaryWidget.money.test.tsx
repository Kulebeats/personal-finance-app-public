/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsProvider, useSettings } from "@/contexts/SettingsContext";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import type { ReportsAnnualResponse } from "@shared/reports";
import AnnualSummaryWidget from "../AnnualSummaryWidget";

vi.mock("wouter", async original => ({
  ...await original<typeof import("wouter")>(),
  useSearch: () => "year=2026",
}));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(),
  USE_MOCK_DATA: false,
}));

const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const zero = money("0.00");
const totals: ReportsAnnualResponse["totals"] = {
  income: money("90071992547409.93"),
  expenses: money("81111111111111.91"),
  savingsContributions: money("71234567890123.96"),
  debtPaid: money("77333333333333.91"),
  netWorth: money("78888888888888.96"),
  netSavings: money("8960881436298.02"),
  savingsRate: 79.1, netSavingsRate: 9.9,
  totalNetWorthChange: zero, avgMonthlyNetWorthChange: zero,
};
const annual: ReportsAnnualResponse = {
  year: 2026, compareYear: 2025, baseCurrency: "ZMW", monthsInRange: 2, totals,
  monthly: Array.from({ length: 12 }, (_, monthIndex) => {
    const periodStart = `2026-${String(monthIndex + 1).padStart(2, "0")}-01`;
    const observed = monthIndex === 1;
    return {
      month: periodStart, periodStart, monthIndex, income: observed ? totals.income : zero,
      expenses: observed ? totals.expenses : zero, savingsContributions: observed ? totals.savingsContributions : zero,
      debtPaid: observed ? totals.debtPaid : zero, netSavings: observed ? totals.netSavings : zero,
      savingsRate: observed ? totals.savingsRate : 0, netSavingsRate: observed ? totals.netSavingsRate : 0,
      netWorthChange: zero,
    };
  }),
  cumulativeSeries: [],
  breakdown: { income: [], expenses: [], savingsContributions: [] },
};
const recorded = {
  status: "recorded", asOf: "2026-02-28", value: money("95678901234567.96"),
  change: { from: "2026-01-31", amount: money("-90071992547403.91") },
} satisfies NonNullable<ReportsAnnualResponse["netWorthInYear"]>;

let client: QueryClient | undefined;
const originalTheme = document.documentElement.className;
afterEach(() => {
  cleanup();
  client?.clear();
  setCalendarTimeZone(null);
  document.documentElement.className = originalTheme;
  vi.unstubAllGlobals();
});

function ViewerSummary() {
  const viewer = useSettings();
  if (viewer.isLoading) return null;
  return <div data-testid="summary-viewer" data-currency={viewer.currency}>
    <AnnualSummaryWidget />
  </div>;
}

async function mount(report: unknown) {
  let response = report;
  const annualReads: string[] = [];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected request ${init?.method} ${url.pathname}`);
    if (url.pathname === "/api/settings/display") {
      return Response.json({ success: true, data: { settings: {
        userId: "synthetic-viewer", currency: "USD", numberFormat: "US", timezone: "Africa/Lusaka", theme: "light",
      } } });
    }
    if (url.pathname === "/api/reports/annual") {
      expect(Object.fromEntries(url.searchParams)).toEqual({ year: "2026", compareYear: "2025", timezone: "Africa/Lusaka" });
      annualReads.push(url.pathname + url.search);
      return Response.json({ success: true, data: response });
    }
    throw new Error(`Unexpected read of ${url.pathname}`);
  }));
  render(<QueryClientProvider client={queryClient}><SettingsProvider><ViewerSummary /></SettingsProvider></QueryClientProvider>);
  expect(await screen.findByTestId("summary-viewer")).toHaveAttribute("data-currency", "USD");
  return { annualReads, replaceReport: (next: unknown) => { response = next; } };
}

async function card(title: string) {
  const details = (await screen.findByText(title, { exact: true })).parentElement;
  if (!details) throw new Error(`Missing annual summary details for ${title}`);
  return within(details);
}

it("displays all five exact ZMW totals and rounds half-cent monthly averages from the elapsed divisor", async () => {
  await mount({ ...annual, netWorthInYear: recorded });
  const expected = [
    ["Total Income", "K90,071,992,547,409.93", "Avg K45,035,996,273,704.97 / mo"],
    ["Total Expenses", "K81,111,111,111,111.91", "Avg K40,555,555,555,555.96 / mo"],
    ["Net Savings", "K8,960,881,436,298.02", "9.9% net savings rate"],
    ["Debt Paid", "K77,333,333,333,333.91", "Avg K38,666,666,666,666.96 / mo"],
    ["Net Worth", "K95,678,901,234,567.96", "-K90,071,992,547,403.91 since 31 Jan 2026"],
  ] as const;
  for (const [title, amount, subtitle] of expected) {
    const details = await card(title);
    expect(details.getByRole("heading", { name: amount })).toBeVisible();
    expect(details.getByText(subtitle)).toBeVisible();
  }
  expect(screen.queryByRole("heading", { name: "K78,888,888,888,888.96" })).not.toBeInTheDocument();
});

it.each([
  { kind: "unstarted year", elapsedMonths: 0, monthsInRange: 1 },
  { kind: "conflicting divisors", elapsedMonths: 3, monthsInRange: 2 },
  { kind: "invalid elapsed count", elapsedMonths: "2", monthsInRange: 2 },
  { kind: "out-of-range count", elapsedMonths: 13, monthsInRange: 13 },
  { kind: "missing legacy divisor", elapsedMonths: 2, monthsInRange: undefined },
])("withholds monthly average subtitles for an $kind while retaining the reported totals", async ({ elapsedMonths, monthsInRange }) => {
  const unstarted = elapsedMonths === 0;
  const flowTotals = unstarted ? { income: zero, expenses: zero, debtPaid: zero, netSavings: zero } : totals;
  const monthly = unstarted
    ? annual.monthly.map(month => ({ ...month, income: zero, expenses: zero, debtPaid: zero, netSavings: zero }))
    : annual.monthly;
  await mount({ ...annual, elapsedMonths, monthsInRange, monthly, totals: { ...totals, ...flowTotals } });

  for (const [title, amount] of [
    ["Total Income", "K90,071,992,547,409.93"], ["Total Expenses", "K81,111,111,111,111.91"],
    ["Debt Paid", "K77,333,333,333,333.91"],
  ]) {
    const details = await card(title);
    expect(details.getByRole("heading", { name: unstarted ? "K0.00" : amount })).toBeVisible();
    expect(details.getByText("Monthly average unavailable")).toBeVisible();
    expect(details.queryByText(/^Avg /)).not.toBeInTheDocument();
  }
  if (unstarted) {
    for (const title of ["Total Income", "Total Expenses", "Net Savings", "Debt Paid"]) {
      expect(screen.getByText(title, { exact: true }).parentElement?.querySelector("polyline, circle")).toBeNull();
    }
  }
});

it("uses only chronological started months for all four flow sparklines and the monthly subtitles", async () => {
  const monthly = annual.monthly.map((month, index) => {
    const [income, expenses, netSavings, debtPaid] = [["30.00", "12.00", "18.00", "6.00"],
      ["0.00", "0.00", "0.00", "0.00"], ["15.00", "6.00", "9.00", "3.00"]][index]
      ?? ["0.00", "0.00", "0.00", "0.00"];
    return { ...month, income: money(income), expenses: money(expenses), netSavings: money(netSavings), debtPaid: money(debtPaid) };
  }).reverse();
  await mount({ ...annual, elapsedMonths: 3, monthsInRange: 3, monthly, totals: { ...totals,
    income: money("45.00"), expenses: money("18.00"), netSavings: money("27.00"), debtPaid: money("9.00") } });

  for (const title of ["Total Income", "Total Expenses", "Net Savings", "Debt Paid"]) {
    const label = await screen.findByText(title, { exact: true });
    expect(label.parentElement?.querySelector("polyline")).toHaveAttribute("points", "0,0 40,24 80,12");
  }
  for (const [title, average] of [["Total Income", "15.00"], ["Total Expenses", "6.00"], ["Debt Paid", "3.00"]]) {
    expect((await card(title)).getByText(`Avg K${average} / mo`)).toBeVisible();
  }
});

it("keeps the exact legacy net-worth total when the report has no current-year history field", async () => {
  await mount(annual);
  const netWorth = await card("Net Worth");
  expect(netWorth.getByRole("heading", { name: "K78,888,888,888,888.96" })).toBeVisible();
  expect(netWorth.getByText("Latest value")).toBeVisible();
});

it.each([
  ["not_recorded", "No net worth history available for 2026"],
  ["incomplete", "Some assets couldn't be valued"],
] as const)("withholds the older total when current-year net worth is %s", async (status, subtitle) => {
  await mount({ ...annual, netWorthInYear: { status, asOf: null, value: null, change: null } });
  const netWorth = await card("Net Worth");
  expect(netWorth.getByRole("heading", { name: "Not available" })).toBeVisible();
  expect(netWorth.getByText(subtitle)).toBeVisible();
  expect(netWorth.queryByRole("heading", { name: "K78,888,888,888,888.96" })).not.toBeInTheDocument();
  expect(netWorth.queryByRole("heading", { name: "K0.00" })).not.toBeInTheDocument();
});

it("withholds invalid amounts and averages while still showing valid net savings and recorded net worth", async () => {
  await mount({
    ...annual,
    totals: { ...totals, income: undefined, expenses: money("missing"), debtPaid: money("12.50", "USD"),
      netWorth: money("missing"), netSavingsRate: null },
    netWorthInYear: { ...recorded, change: { ...recorded.change, amount: money("34.25", "USD") } },
  });
  for (const title of ["Total Income", "Total Expenses", "Debt Paid"]) {
    const details = await card(title);
    expect(details.getByRole("heading", { name: "Not available" })).toBeVisible();
    expect(details.getByText("Monthly average unavailable")).toBeVisible();
    expect(details.queryByText(/^Avg /)).not.toBeInTheDocument();
  }
  const savings = await card("Net Savings");
  expect(savings.getByRole("heading", { name: "K8,960,881,436,298.02" })).toBeVisible();
  expect(savings.getByText("Net savings rate unavailable")).toBeVisible();
  const netWorth = await card("Net Worth");
  expect(netWorth.getByRole("heading", { name: "K95,678,901,234,567.96" })).toBeVisible();
  expect(netWorth.getByText("As of 28 Feb 2026")).toBeVisible();
  expect(netWorth.queryByText(/since/)).not.toBeInTheDocument();
});

it.each([
  { kind: "missing", amount: undefined, rate: undefined, change: undefined },
  { kind: "invalid", amount: money("12.50", "USD"), rate: "9.9", change: "10" },
])("withholds $kind net savings fields even when legacy contributions are available", async ({ amount, rate, change }) => {
  await mount({
    ...annual,
    totals: { ...totals, netSavings: amount, netSavingsRate: rate },
    comparison: { netSavingsChangePct: change, savingsContributionsChangePct: 15 },
    monthly: annual.monthly.map((month) => ({ ...month, netSavings: amount })),
  });

  const details = (await screen.findByText("Net Savings", { exact: true })).parentElement!;
  const savings = within(details.parentElement!);
  expect(savings.getByRole("heading", { name: "Not available" })).toBeVisible();
  expect(savings.getByText("Net savings rate unavailable")).toBeVisible();
  expect(savings.queryByText(/%$/)).not.toBeInTheDocument();
  expect(savings.queryByText("K71,234,567,890,123.96")).not.toBeInTheDocument();
  expect(details.querySelector("polyline, circle")).toBeNull();
  expect((await card("Total Income")).getByRole("heading", { name: "K90,071,992,547,409.93" })).toBeVisible();
});

it.each([
  ["missing report currency", { ...annual, baseCurrency: undefined }],
  ["invalid report currency", { ...annual, baseCurrency: "not-a-currency" }],
  ["missing totals", { ...annual, totals: undefined }],
  ["a truthy primitive report", "unexpected annual response"],
] as const)("offers a fresh read for %s without publishing substitute amounts", async (_case, invalid) => {
  const { annualReads, replaceReport } = await mount(invalid);
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load annual summary");
  expect(screen.queryByText("Total Income", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText(/^(?:K|\$)/)).not.toBeInTheDocument();
  replaceReport(annual);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await card("Total Income")).getByRole("heading", { name: "K90,071,992,547,409.93" })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(annualReads).toHaveLength(2);
  expect(annualReads[1]).toBe(annualReads[0]);
});
