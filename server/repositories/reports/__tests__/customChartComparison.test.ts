import { beforeEach, describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import type { CustomChartQueryConfig, ReportsCashflowResponse, ReportsNetWorthResponse } from "@shared/reports";
import { executeCustomChart } from "../AnalyticsForecastRepository";

const source = vi.hoisted(() => ({ transaction: vi.fn(), today: vi.fn() }));
vi.mock("../../../db", () => ({ db: { transaction: source.transaction } }));
vi.mock("../../../services/householdCalendarToday", async original => ({
  ...await original<typeof import("../../../services/householdCalendarToday")>(),
  householdToday: source.today,
}));

const householdId = "house-123";
const reader = { userId: "reader", scope: "mine" };
const dates = { from: "2028-01-01", to: "2028-12-31" };
const today = "2028-02-29";
const tx = {};
const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const config = (primaryMetric: string): CustomChartQueryConfig => ({
  name: "Compare", chartType: "line", primaryMetric, period: "monthly", showComparison: true,
});

function context() {
  return {
    getHouseholdCurrency: async () => "ZMW",
    spending: { getSpendingBreakdown: vi.fn() },
    cashflow: { getCashflow: vi.fn() },
    netWorth: { getNetWorth: vi.fn(), getNetWorthComparison: vi.fn() },
  };
}

function cashflow(income: string, currency = "ZMW", year = 2028) {
  const savings = new Decimal(income).minus(7);
  const savingsRate = savings.div(income).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
  const totals = { income: money(income, currency), expenses: money("7.00", currency), savings: money(savings.toFixed(2), currency),
    debt: money("0.00", currency), savingsRate };
  return {
    range: { from: `${year}-01-01`, to: `${year}-12-31`, interval: "month", baseCurrency: currency, elapsedPeriods: 1 },
    series: [{ periodStart: `${year}-01-01`, periodEnd: `${year}-01-01`, label: `Jan ${year}`, ...totals }],
    totals,
  } satisfies ReportsCashflowResponse;
}

function worth(historyCoverage: ReportsNetWorthResponse["historyCoverage"], points: Array<{ x: string; amount: string }>, incomplete = false) {
  return { historyCoverage, incomplete, series: [{ id: "Net Worth", data: points.map(({ x, amount }) => ({ x, y: money(amount) })) }] };
}

beforeEach(() => {
  vi.resetAllMocks();
  source.today.mockResolvedValue(today);
  source.transaction.mockImplementation(async (read: (executor: typeof tx) => Promise<unknown>) => read(tx));
});

describe("custom chart last-year comparison", () => {
  it.each([undefined, false])("does no paired read when comparison is %s", async showComparison => {
    const ctx = context();
    ctx.cashflow.getCashflow.mockResolvedValue(cashflow("20.00"));
    const chart = await executeCustomChart(ctx, householdId, { config: { ...config("income"), showComparison }, ...dates });

    expect(chart).not.toHaveProperty("comparison");
    expect(ctx.cashflow.getCashflow).toHaveBeenCalledTimes(1);
    expect(source.transaction).not.toHaveBeenCalled();
    expect(source.today).not.toHaveBeenCalled();
  });

  it("keeps exact primary money, existing secondary points and a leap-day aligned previous read in one snapshot", async () => {
    const ctx = context();
    const income = "90071992547409.93";
    ctx.cashflow.getCashflow.mockResolvedValueOnce(cashflow(income)).mockResolvedValueOnce(cashflow("19.01", "ZMW", 2027));
    const chart = await executeCustomChart(ctx, householdId, { config: { ...config("income"), secondaryMetric: "expenses" }, ...dates, ...reader });

    expect(chart.data).toEqual([{ label: "Jan 2028", primary: Number(income), secondary: 7 }]);
    expect(chart.totals).toEqual({ primary: Number(income), secondary: 7, average: Number(income) });
    expect(chart.money).toEqual({
      points: [{ label: "Jan 2028", primary: money(income), secondary: money("7.00") }],
      totals: { primary: money(income), secondary: money("7.00"), average: money(income) },
    });
    expect(chart.comparison).toEqual({ metric: "income", currency: "ZMW",
      current: { from: dates.from, to: today, value: money("90071992547409.93") },
      previous: { from: "2027-01-01", to: "2027-02-28", value: money("19.01") },
    });
    expect(source.transaction).toHaveBeenCalledTimes(1);
    expect(source.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
    expect(ctx.cashflow.getCashflow.mock.calls).toEqual([
      [householdId, { ...dates, ...reader, interval: "month" }, { tx, today }],
      [householdId, { from: "2027-01-01", to: "2027-02-28", ...reader, interval: "month" }, { tx, today }],
    ]);
  });

  it.each([["savingsRate", 65, 66.67], ["savings", money("13.00"), money("14.00")]] as const)(
    "uses the %s aggregate without deriving it from plotted numbers", async (metric, current, previous) => {
      const ctx = context();
      const withZeroMonth = (report: ReportsCashflowResponse, year: number): ReportsCashflowResponse => ({
        ...report,
        range: { ...report.range, elapsedPeriods: 2 },
        series: [...report.series, { periodStart: `${year}-02-01`, periodEnd: `${year}-02-01`, label: `Feb ${year}`,
          income: money("0.00"), expenses: money("0.00"), savings: money("0.00"), debt: money("0.00"), savingsRate: 0 }],
      });
      ctx.cashflow.getCashflow.mockResolvedValueOnce(withZeroMonth(cashflow("20.00"), 2028))
        .mockResolvedValueOnce(withZeroMonth(cashflow("21.00", "ZMW", 2027), 2027));
      const chart = await executeCustomChart(ctx, householdId, { config: config(metric), ...dates });
      expect(chart.comparison).toMatchObject({ metric, current: { value: current }, previous: { value: previous } });
    },
  );

  it("compares full grouped totals through the authorized reader even when only some groups are plotted", async () => {
    const ctx = context();
    ctx.spending.getSpendingBreakdown
      .mockResolvedValueOnce({ range: { ...dates, baseCurrency: "ZMW" }, total: money("100.03"),
        items: [{ entityId: "a", label: "Test", value: money("10.00") }] })
      .mockResolvedValueOnce({ range: { from: "2027-01-01", to: "2027-02-28", baseCurrency: "ZMW" }, total: money("80.02"),
        items: [{ entityId: "a", label: "Test", value: money("8.00") }] });
    const chart = await executeCustomChart(ctx, householdId, { config: { ...config("expenses"), groupBy: "merchant" }, ...dates, ...reader });

    expect(chart.data).toEqual([{ label: "Test", primary: 10, groupKey: "a" }]);
    expect(chart.totals).toMatchObject({ primary: 100.03, average: 10 });
    expect(chart.comparison).toMatchObject({ metric: "expenses", current: { value: money("100.03") }, previous: { value: money("80.02") } });
    expect(ctx.spending.getSpendingBreakdown).toHaveBeenLastCalledWith(householdId, {
      from: "2027-01-01", to: "2027-02-28", ...reader, groupBy: "merchant", type: "expense",
    });
  });

  it("compares the latest in-range complete net worth with both observation dates", async () => {
    const ctx = context();
    ctx.netWorth.getNetWorthComparison.mockResolvedValueOnce({
      current: worth("snapshots", [
        { x: "2028-01-30", amount: "20.00" }, { x: "2028-02-29", amount: "-2.75" }, { x: "2028-03-01", amount: "500.00" },
      ]),
      previous: worth("snapshots", [{ x: "2027-02-27", amount: "0.00" }]),
    });
    const signedReader = { ...reader, scope: "household" };
    const chart = await executeCustomChart(ctx, householdId, { config: config("netWorth"), ...dates, ...signedReader });

    expect(chart.data.map(({ primary }) => primary)).toEqual([20, -2.75]);
    expect(chart.totals).toMatchObject({ primary: -2.75, average: 8.63 });
    expect(chart.comparison).toEqual({ metric: "netWorth", currency: "ZMW",
      current: { from: dates.from, to: today, asOf: today, value: money("-2.75") },
      previous: { from: "2027-01-01", to: "2027-02-28", asOf: "2027-02-27", value: money("0.00") },
    });
    expect(ctx.netWorth.getNetWorthComparison).toHaveBeenCalledTimes(1);
    expect(ctx.netWorth.getNetWorthComparison).toHaveBeenCalledWith(householdId,
      { from: dates.from, to: today, interval: "month", ...signedReader }, { from: "2027-01-01", to: "2027-02-28" });
    expect(ctx.netWorth.getNetWorth).not.toHaveBeenCalled();
  });

  it.each([false, true])("offers no comparison when prior worth is outside the period or incomplete (%s)", async incomplete => {
    const ctx = context();
    ctx.netWorth.getNetWorthComparison.mockResolvedValueOnce({
      current: worth("snapshots", [{ x: today, amount: "3.00" }]),
      previous: worth("current_only", [{ x: incomplete ? "2027-02-27" : today, amount: "99.00" }], incomplete),
    });
    const chart = await executeCustomChart(ctx, householdId, { config: config("netWorth"), ...dates });
    expect(chart.comparison).toBeNull();
    expect(chart.netWorth).toMatchObject({ status: "recorded", value: money("3.00") });
    expect(ctx.netWorth.getNetWorth).not.toHaveBeenCalled();
  });

  it("preserves a current-only valuation in own scope without comparing it with separate history", async () => {
    const ctx = context();
    ctx.netWorth.getNetWorthComparison.mockResolvedValueOnce({
      current: worth("current_only", [{ x: today, amount: "9.00" }]), previous: null,
    });
    const chart = await executeCustomChart(ctx, householdId, { config: config("netWorth"), ...dates, ...reader });
    expect(chart.netWorth).toEqual({ status: "live", asOf: today, value: money("9.00"), change: null });
    expect(chart.data).toEqual([]);
    expect(chart.comparison).toBeNull();
    expect(ctx.netWorth.getNetWorth).not.toHaveBeenCalled();
  });

  it("does not query a prior period when the selected year is wholly future", async () => {
    const ctx = context();
    const future = { from: "2029-01-01", to: "2029-12-31" };
    const zero = money("0.00");
    ctx.cashflow.getCashflow.mockResolvedValue({
      range: { ...future, interval: "month", baseCurrency: "ZMW", elapsedPeriods: 0 },
      series: [], totals: { income: zero, expenses: zero, savings: zero, debt: zero, savingsRate: 0 },
    });
    const chart = await executeCustomChart(ctx, householdId, { config: config("income"), ...future });
    expect(chart.data).toEqual([]);
    expect(chart.comparison).toBeNull();
    expect(ctx.cashflow.getCashflow).toHaveBeenCalledTimes(1);
  });

  it("caps non-comparing chart worth to the injected household calendar", async () => {
    const ctx = { ...context(), getHouseholdToday: async () => today };
    ctx.netWorth.getNetWorth.mockResolvedValue(worth("snapshots", [{ x: today, amount: "5.00" }, { x: "2028-03-01", amount: "100.00" }]));
    const chart = await executeCustomChart(ctx, householdId, { config: { ...config("netWorth"), showComparison: false }, ...dates });
    expect(chart.data).toEqual([{ label: today, primary: 5 }]);
    expect(chart).not.toHaveProperty("comparison");
  });

  it("rejects partial-year selections, mixed currencies and failed prior reads", async () => {
    const ctx = context();
    await expect(executeCustomChart(ctx, householdId, { config: config("income"), from: dates.from, to: today })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(ctx.cashflow.getCashflow).not.toHaveBeenCalled();

    ctx.cashflow.getCashflow.mockResolvedValueOnce(cashflow("20.00")).mockResolvedValueOnce(cashflow("10.00", "USD", 2027));
    await expect(executeCustomChart(ctx, householdId, { config: config("income"), ...dates })).rejects.toThrow();

    const failure = new Error("Prior report failed");
    ctx.cashflow.getCashflow.mockResolvedValueOnce(cashflow("20.00")).mockRejectedValueOnce(failure);
    await expect(executeCustomChart(ctx, householdId, { config: config("income"), ...dates })).rejects.toBe(failure);
  });
});
