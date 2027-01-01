/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReportsAnnualResponse, ReportsDebtResponse, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import AnnualSummaryWidget from "@/components/dashboard/AnnualSummaryWidget";
import { protectedFetch } from "@/lib/protected-fetch";
import { reportKeys, useReportsAnnual, useReportsDebt, useReportsSubcategoryBreakdown } from "../use-reports";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));
vi.mock("@/lib/mockReportsData", async original => ({
  ...await original<typeof import("@/lib/mockReportsData")>(), USE_MOCK_DATA: false,
}));
vi.mock("@/lib/calendarZone", async original => ({
  ...await original<typeof import("@/lib/calendarZone")>(),
  useCalendarYearMonth: () => ({ year: 2026, month: 5 }),
}));
vi.mock("@/contexts/SettingsContext", () => ({
  useSettings: () => ({ timezone: "Africa/Lusaka" }),
  useFormatters: () => ({ formatCurrency: (amount: string, currency: string) => `${currency} ${amount}` }),
}));

const timezone = "Africa/Lusaka";
const annualParams = { year: 2026, compareYear: 2025 };
const yearRange = { from: "2026-01-01", to: "2026-12-31" };
const annualKey = reportKeys.annual({ ...annualParams, timezone });
const debtKey = reportKeys.debt({ ...yearRange, timezone });
const breakdownParams = { ...yearRange, type: "debt" } as const;
const breakdownKey = reportKeys.subcategoryBreakdown({ ...breakdownParams, timezone });
const annualUrl = "/api/reports/annual?year=2026&compareYear=2025&timezone=Africa%2FLusaka";
const debtUrl = "/api/reports/debt?from=2026-01-01&to=2026-12-31&timezone=Africa%2FLusaka";
const breakdownUrl = "/api/reports/spending/subcategory?from=2026-01-01&to=2026-12-31&type=debt&timezone=Africa%2FLusaka";
const money = (amount: string) => ({ amount, currency: "ZMW" });
const zero = money("0.00");
const range = { ...yearRange, currency: "ZMW" };
const success = (data: unknown) => Response.json({ success: true, data });
const refusal = () => Response.json({
  success: false, error: { code: "FORBIDDEN", message: "Private report diagnostic" },
}, { status: 403 });

function annual(income: string): ReportsAnnualResponse {
  return {
    ...annualParams, baseCurrency: "ZMW", monthsInRange: 12, elapsedMonths: 5,
    totals: {
      income: money(income), expenses: zero, netSavings: money(income), savingsContributions: zero,
      debtPaid: zero, netWorth: zero, totalNetWorthChange: zero, avgMonthlyNetWorthChange: zero,
      savingsRate: 100, netSavingsRate: 100,
    },
    monthly: [], cumulativeSeries: [], breakdown: { income: [], expenses: [], savingsContributions: [] },
  };
}

function debt(total: string): ReportsDebtResponse {
  return {
    range, elapsedMonths: 5, totalDebt: money(total),
    debtByType: [{ type: "credit", balance: money(total), accounts: 1 }],
    paymentTrend: [], topDebtAccounts: [],
  };
}

const noPayments = { range, type: "debt", total: zero, items: [] } satisfies ReportsSubcategoryBreakdownResponse;
const earlierAnnual = annual("125.25");
const currentAnnual = annual("136.00");
const earlierDebt = debt("480.50");
const currentDebt = debt("360.25");
const fetchReport = vi.mocked(protectedFetch);
let client: QueryClient;
let wasOnline: boolean;

function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function expectReads(...urls: string[]) {
  expect(fetchReport.mock.calls.map(([input]) => input)).toEqual(urls);
  for (const [, init] of fetchReport.mock.calls) {
    expect(init).toMatchObject({ credentials: "include", signal: expect.any(AbortSignal) });
  }
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  focusManager.setFocused(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchReport.mockImplementation(async input => { throw new Error(`Unexpected report read: ${input}`); });
});

afterEach(() => {
  cleanup();
  client.clear();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(wasOnline);
  fetchReport.mockReset();
});

it("rechecks a warm annual key on remount even when options request cached data", async () => {
  fetchReport.mockResolvedValueOnce(success(earlierAnnual));
  const initial = renderHook(() => useReportsAnnual(annualParams), { wrapper: Wrapper });
  await waitFor(() => expect(initial.result.current.data).toEqual(earlierAnnual));
  initial.unmount();

  const refresh = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(refresh.promise);
  const { result } = renderHook(() => useReportsAnnual(annualParams, {
    staleTime: Infinity, refetchOnMount: false,
  }), { wrapper: Wrapper });
  expect(result.current.data).toBeUndefined();
  await waitFor(() => expectReads(annualUrl, annualUrl));
  expect(result.current).toMatchObject({ data: undefined, dataUpdatedAt: 0, isLoading: true, fetchStatus: "fetching" });

  await act(async () => refresh.resolve(success(currentAnnual)));
  await waitFor(() => expect(result.current.data).toEqual(currentAnnual));
  expect(client.getQueryData(annualKey)).toEqual(currentAnnual);
});

it.each(["active", "none"] as const)("supersedes a first annual read on exact invalidation (%s)", async refetchType => {
  const superseded = Promise.withResolvers<Response>();
  const replacement = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(superseded.promise).mockReturnValueOnce(replacement.promise);
  const { result } = renderHook(() => useReportsAnnual(annualParams), { wrapper: Wrapper });
  await waitFor(() => expectReads(annualUrl));
  const oldSignal = fetchReport.mock.calls[0][1]?.signal;

  act(() => { void client.invalidateQueries({ queryKey: annualKey, exact: true, refetchType }); });
  expect(oldSignal?.aborted).toBe(true);
  if (refetchType === "none") {
    await act(async () => superseded.resolve(success(earlierAnnual)));
    expectReads(annualUrl);
    expect(client.getQueryState(annualKey)).toMatchObject({ isInvalidated: true, fetchStatus: "idle" });
    expect(result.current.data).toBeUndefined();
    act(() => { void result.current.refetch(); });
  }

  await waitFor(() => expectReads(annualUrl, annualUrl));
  expect(result.current.data).toBeUndefined();
  await act(async () => replacement.resolve(success(currentAnnual)));
  await waitFor(() => expect(result.current.data).toEqual(currentAnnual));
  if (refetchType === "active") await act(async () => superseded.resolve(success(earlierAnnual)));
  expect(client.getQueryData(annualKey)).toEqual(currentAnnual);
  expect(result.current.data).toEqual(currentAnnual);
});

it.each(["focus", "reconnect"] as const)("runs one debt refresh for two observers on %s", async event => {
  const pending = Promise.withResolvers<Response>();
  fetchReport.mockResolvedValueOnce(success(earlierDebt)).mockReturnValueOnce(pending.promise);
  const mount = () => renderHook(() => useReportsDebt(yearRange, {
    staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false,
  }), { wrapper: Wrapper });
  const first = mount();
  const second = mount();
  await waitFor(() => {
    expect(first.result.current.data).toEqual(earlierDebt);
    expect(second.result.current.data).toEqual(earlierDebt);
  });
  expectReads(debtUrl);

  if (event === "focus") {
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
  } else {
    act(() => {
      onlineManager.setOnline(false);
      void client.refetchQueries({ queryKey: debtKey, exact: true });
    });
    await waitFor(() => expect(second.result.current.fetchStatus).toBe("paused"));
    expect(first.result.current.data).toBeUndefined();
    expect(second.result.current.data).toBeUndefined();
    expectReads(debtUrl);
    act(() => onlineManager.setOnline(true));
  }
  await waitFor(() => {
    expect(first.result.current.fetchStatus).toBe("fetching");
    expect(second.result.current.fetchStatus).toBe("fetching");
  });
  expectReads(debtUrl, debtUrl);
  expect(first.result.current.data).toBeUndefined();
  expect(second.result.current.data).toBeUndefined();
  await act(async () => pending.resolve(refusal()));
  await waitFor(() => {
    expect(first.result.current.error).toMatchObject({ status: 403 });
    expect(second.result.current.error).toMatchObject({ status: 403 });
  });
  expect(first.result.current.data).toBeUndefined();
  expect(second.result.current.data).toBeUndefined();
  expect(client.getQueryData(debtKey)).toEqual(earlierDebt);

  fetchReport.mockResolvedValueOnce(success(currentDebt));
  await act(async () => { await first.result.current.refetch(); });
  await waitFor(() => expect(second.result.current.data).toEqual(currentDebt));
  expectReads(debtUrl, debtUrl, debtUrl);
});

it("does not expose or read a cached subcategory report until enabled", async () => {
  client.setQueryData(breakdownKey, noPayments);
  const { result, rerender } = renderHook(({ enabled }) => useReportsSubcategoryBreakdown(breakdownParams, {
    enabled, refetchOnWindowFocus: "always",
  }), { wrapper: Wrapper, initialProps: { enabled: false } });
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  expect(result.current.data).toBeUndefined();
  expectReads();

  const confirmed = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(confirmed.promise);
  rerender({ enabled: true });
  await waitFor(() => expectReads(breakdownUrl));
  expect(result.current.data).toBeUndefined();
  await act(async () => confirmed.resolve(success(noPayments)));
  await waitFor(() => expect(result.current.data).toEqual(noPayments));
});

it("withholds the warm Home summary on remount and labels a refresh after mount confirmation", async () => {
  client.setQueryData(annualKey, earlierAnnual);
  const verification = Promise.withResolvers<Response>();
  const refresh = Promise.withResolvers<Response>();
  fetchReport.mockReturnValueOnce(verification.promise).mockReturnValueOnce(refresh.promise);
  // The app keeps its query client mounted while pages come and go.
  const home = render(null, { wrapper: Wrapper });
  const mount = () => home.rerender(<AnnualSummaryWidget />);

  act(() => onlineManager.setOnline(false));
  mount();
  expect(screen.getByRole("status")).toHaveTextContent("Connect to the internet to load annual data.");
  expect(screen.queryByText("ZMW 125.25", { exact: true })).not.toBeInTheDocument();
  expectReads();
  home.rerender(null);

  act(() => onlineManager.setOnline(true));
  mount();
  await waitFor(() => expectReads(annualUrl));
  expect(screen.getByRole("status")).toHaveTextContent("Loading annual data...");
  expect(screen.queryByText("ZMW 125.25", { exact: true })).not.toBeInTheDocument();
  await act(async () => verification.resolve(success(currentAnnual)));
  expect(await screen.findByText("ZMW 136.00", { exact: true })).toBeInTheDocument();

  act(() => { void client.refetchQueries({ queryKey: annualKey, exact: true }); });
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Refreshing annual data…"));
  expect(screen.getByText("ZMW 136.00", { exact: true })).toBeInTheDocument();
  await act(async () => refresh.resolve(refusal()));
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load annual summary");
  expect(screen.queryByText("ZMW 136.00", { exact: true })).not.toBeInTheDocument();
  expectReads(annualUrl, annualUrl);
});
