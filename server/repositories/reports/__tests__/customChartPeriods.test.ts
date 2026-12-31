import { describe, expect, it, vi } from "vitest";
import type { NetWorthHistoryCoverage, ReportsCashflowResponse, ReportsNetWorthResponse } from "@shared/reports";
import { executeCustomChart } from "../AnalyticsForecastRepository";

const range = { from: "2025-12-15", to: "2026-07-18", interval: "month", baseCurrency: "ZMW" } as const;
const money = (amount: string) => ({ amount, currency: "ZMW" });
const monthly = (periodStart: string, label: string, income: string, expenses: string, savings: string, savingsRate: number) => ({
  periodStart, periodEnd: periodStart, label,
  income: money(income), expenses: money(expenses), savings: money(savings), savingsRate, debt: money("0.00"),
});
const cashflow: ReportsCashflowResponse = {
  range,
  series: [
    monthly("2025-12-01", "Dec 2025", "2.00", "0.10", "1.90", 95),
    monthly("2026-01-01", "Jan 2026", "1.00", "0.10", "0.90", 90),
    monthly("2026-02-01", "Feb 2026", "9.00", "7.20", "1.80", 20),
    monthly("2026-04-01", "Apr 2026", "1.00", "0.30", "0.70", 70),
    monthly("2026-07-01", "Jul 2026", "1.00", "0.40", "0.60", 60),
  ],
  totals: { income: money("14.00"), expenses: money("8.10"), savings: money("5.90"), savingsRate: 42.14, debt: money("0.00") },
};

const context = {
  getHouseholdCurrency: async () => "ZMW",
  spending: { getSpendingBreakdown: vi.fn() },
  cashflow: { getCashflow: vi.fn().mockResolvedValue(cashflow) },
  netWorth: {
    getNetWorth: vi.fn().mockResolvedValue({
      series: [{ data: [
        { x: "2026-01-22", y: money("3.00") },
        { x: "2026-02-26", y: money("2.00") },
        { x: "2026-07-01", y: money("4.00") },
      ] }],
    }),
  },
};

const elapsedRange = { ...range, from: "2026-01-01", elapsedPeriods: 4 };
const elapsedCashflow: ReportsCashflowResponse = {
  range: elapsedRange,
  series: [
    monthly("2026-01-01", "Jan 2026", "8.00", "3.00", "5.00", 62.5),
    monthly("2026-02-01", "Feb 2026", "0.00", "0.00", "0.00", 0),
    monthly("2026-03-01", "Mar 2026", "3.00", "2.00", "1.00", 33.33),
    monthly("2026-04-01", "Apr 2026", "4.00", "5.00", "-1.00", -25),
    monthly("2026-05-01", "May 2026", "0.00", "0.00", "0.00", 0),
    monthly("2026-06-01", "Jun 2026", "0.00", "0.00", "0.00", 0),
    monthly("2026-07-01", "Jul 2026", "0.00", "0.00", "0.00", 0),
  ],
  totals: { income: money("15.00"), expenses: money("10.00"), savings: money("5.00"), savingsRate: 33.33, debt: money("0.00") },
};

const withCashflow = (response: Partial<ReportsCashflowResponse>) => ({
  ...context,
  cashflow: { getCashflow: vi.fn().mockResolvedValue(response) },
});

const withNetWorth = (
  historyCoverage: NetWorthHistoryCoverage,
  data: ReportsNetWorthResponse["series"][number]["data"],
  incomplete = false,
) => ({
  ...context,
  netWorth: { getNetWorth: vi.fn().mockResolvedValue({ historyCoverage, series: [{ id: "Net Worth", data }], incomplete }) },
});
const netWorthConfig = { name: "Net worth", chartType: "line", primaryMetric: "netWorth", period: "quarterly" } as const;

describe("custom chart calendar buckets", () => {
  it.each([
    ["monthly", ["Dec 2025", "Jan 2026", "Feb 2026", "Apr 2026", "Jul 2026"], [0.1, 0.1, 7.2, 0.3, 0.4], [2, 1, 9, 1, 1]],
    ["quarterly", ["Q4 2025", "Q1 2026", "Q2 2026", "Q3 2026"], [0.1, 7.3, 0.3, 0.4], [2, 10, 1, 1]],
    ["biannual", ["H2 2025", "H1 2026", "H2 2026"], [0.1, 7.6, 0.4], [2, 11, 1]],
    ["annual", ["2025", "2026"], [0.1, 8], [2, 12]],
  ] as const)("uses %s calendar periods while retaining totals and precision", async (period, labels, primary, secondary) => {
    const config = { name: "Trends", chartType: "line", primaryMetric: "expenses", secondaryMetric: "income", period };
    const result = await executeCustomChart(context, "house-123",
      { config, from: range.from, to: range.to });

    expect(result.data.map(point => point.label)).toEqual(labels);
    expect(result.data.map(point => point.primary)).toEqual(primary);
    expect(result.data.map(point => point.secondary)).toEqual(secondary);
    expect(result.totals).toMatchObject({ primary: 8.1, secondary: 14 });
  });

  it("calculates a quarterly savings rate from the quarter's income and savings", async () => {
    const config = { name: "Savings rate", chartType: "line", primaryMetric: "savingsRate", period: "quarterly" as const };
    const result = await executeCustomChart(context, "house-123",
      { config, from: range.from, to: range.to });

    expect(result.data.find(point => point.label === "Q1 2026")).toEqual({ label: "Q1 2026", primary: 27 });
    expect(result.totals).toEqual({ primary: 42.14 });
    expect(result).not.toHaveProperty("money");
  });

  it("keeps real zero activity and excludes future placeholders from monthly amounts and averages", async () => {
    const config = { name: "Cash flow", chartType: "line", primaryMetric: "netSavings", secondaryMetric: "expenses" };
    const result = await executeCustomChart(withCashflow(elapsedCashflow), "house-123", {
      config, from: elapsedRange.from, to: elapsedRange.to,
    });

    expect(result.data).toEqual([
      { label: "Jan 2026", primary: 5, secondary: 3 },
      { label: "Feb 2026", primary: 0, secondary: 0 },
      { label: "Mar 2026", primary: 1, secondary: 2 },
      { label: "Apr 2026", primary: -1, secondary: 5 },
    ]);
    expect(result.totals).toEqual({ primary: 5, secondary: 10, average: 1.25 });
    expect(result.money).toEqual({
      points: [
        { label: "Jan 2026", primary: money("5.00"), secondary: money("3.00") },
        { label: "Feb 2026", primary: money("0.00"), secondary: money("0.00") },
        { label: "Mar 2026", primary: money("1.00"), secondary: money("2.00") },
        { label: "Apr 2026", primary: money("-1.00"), secondary: money("5.00") },
      ],
      totals: { primary: money("5.00"), secondary: money("10.00"), average: money("1.25") },
    });
  });

  it("keeps a partial quarter and omits quarters with no started months", async () => {
    const config = { name: "Savings rate", chartType: "line", primaryMetric: "savingsRate", period: "quarterly" as const };
    const result = await executeCustomChart(withCashflow(elapsedCashflow), "house-123", {
      config, from: elapsedRange.from, to: elapsedRange.to,
    });

    expect(result.data).toEqual([{ label: "Q1 2026", primary: 54.55 }, { label: "Q2 2026", primary: -25 }]);
    expect(result.totals).toEqual({ primary: 33.33 });
  });

  it.each(["expenses", "savingsRate"])("returns no %s point before the first month has started", async primaryMetric => {
    const futureRange = { ...elapsedRange, from: "2026-07-15", elapsedPeriods: 0 };
    const placeholder = monthly("2026-07-01", "Jul 2026", "0.00", "0.00", "0.00", 0);
    const { income, expenses, savings, savingsRate, debt } = placeholder;
    const response = {
      range: futureRange,
      series: [placeholder],
      totals: { income, expenses, savings, savingsRate, debt },
    };
    const result = await executeCustomChart(withCashflow(response), "house-123", {
      config: { name: "Future", chartType: "line", primaryMetric }, from: futureRange.from, to: futureRange.to,
    });

    expect(result.data).toEqual([]);
    expect(result.totals.primary).toBe(0);
  });

  it("keeps all supplied months for legacy cashflow producers without range metadata", async () => {
    const { series, totals } = elapsedCashflow;
    const result = await executeCustomChart(withCashflow({ series, totals }), "house-123", {
      config: { name: "Legacy income", chartType: "line", primaryMetric: "income" },
      from: elapsedRange.from, to: elapsedRange.to,
    });

    expect(result.data).toHaveLength(7);
    expect(result.data.at(-1)).toEqual({ label: "Jul 2026", primary: 0 });
    expect(result.totals.primary).toBe(15);
    expect(result.money?.points.at(-1)).toEqual({ label: "Jul 2026", primary: money("0.00") });
    expect(result.money?.totals).toEqual({ primary: money("15.00"), average: money("2.14") });
  });

  it("takes the last available net worth observation in each quarter", async () => {
    const config = { name: "Net worth", chartType: "line", primaryMetric: "netWorth", period: "quarterly" as const };
    const result = await executeCustomChart(context, "house-123",
      { config, from: range.from, to: range.to });

    expect(result.data).toEqual([{ label: "Q1 2026", primary: 2 }, { label: "Q3 2026", primary: 4 }]);
  });

  it("uses latest in-range balances for each quarter and the total, with an average across shown balances", async () => {
    const chartContext = withNetWorth("snapshots", [
      { x: "2026-02-26", y: money("-2.00") },
      { x: "2025-12-14", y: { amount: "900.00", currency: "USD" } },
      { x: "2026-01-22", y: money("3.00") },
      { x: "2026-07-19", y: money("600.00") },
      { x: "2026-07-18", y: money("0.00") },
    ]);
    const result = await executeCustomChart(chartContext, "house-123", {
      config: netWorthConfig, from: range.from, to: range.to, scope: "mine", userId: "reader",
    });

    expect(chartContext.netWorth.getNetWorth).toHaveBeenCalledWith("house-123", {
      from: range.from, to: range.to, interval: "month", scope: "mine", userId: "reader",
    });
    expect(result.data).toEqual([{ label: "Q1 2026", primary: -2 }, { label: "Q3 2026", primary: 0 }]);
    expect(result.totals).toMatchObject({ primary: 0, average: -1 });
    expect(result.money).toEqual({
      points: [{ label: "Q1 2026", primary: money("-2.00") }, { label: "Q3 2026", primary: money("0.00") }],
      totals: { primary: money("0.00"), average: money("-1.00") },
    });
    expect(result.netWorth).toEqual({
      status: "recorded", asOf: "2026-07-18", value: money("0.00"),
      change: { from: "2026-01-22", amount: money("-3.00") },
    });
  });

  it("averages signed recorded balances in Decimal before projecting the chart numbers", async () => {
    const first = "-90071992547409.92", latest = "-90071992547409.94", average = "-90071992547409.93";
    const chartContext = withNetWorth("snapshots", [
      { x: "2026-02-26", y: money(first) }, { x: "2026-05-16", y: money(latest) },
    ]);
    const result = await executeCustomChart(chartContext, "house-123", { config: netWorthConfig, from: range.from, to: range.to });

    expect(result.data).toEqual([{ label: "Q1 2026", primary: Number(first) }, { label: "Q2 2026", primary: Number(latest) }]);
    expect(result.totals).toMatchObject({ primary: Number(latest), average: Number(average) });
    expect(result.money).toEqual({
      points: [{ label: "Q1 2026", primary: money(first) }, { label: "Q2 2026", primary: money(latest) }],
      totals: { primary: money(latest), average: money(average) },
    });
  });

  it("leaves an unrecorded year empty when the fallback balance is outside it", async () => {
    const chartContext = withNetWorth("current_only", [{ x: "2026-02-26", y: money("900.00") }]);
    const result = await executeCustomChart(chartContext, "house-123", {
      config: netWorthConfig, from: "2025-01-01", to: "2025-12-31",
    });

    expect(result.data).toEqual([]);
    expect(result.totals).toEqual({ primary: 0 });
    expect(result.netWorth).toEqual({ status: "not_recorded", asOf: null, value: null, change: null });
    expect(result).not.toHaveProperty("money");
  });

  it("publishes an in-range complete live balance only as explicitly live metadata", async () => {
    const chartContext = withNetWorth("current_only", [{ x: "2026-02-26", y: money("-9.00") }]);
    const result = await executeCustomChart(chartContext, "house-123", { config: netWorthConfig, from: range.from, to: range.to });

    expect(result.data).toEqual([]);
    expect(result.totals).toEqual({ primary: 0 });
    expect(result.netWorth).toEqual({ status: "live", asOf: "2026-02-26", value: money("-9.00"), change: null });
    expect(result).not.toHaveProperty("money");
  });

  it("withholds an incomplete in-range balance and has no basis for an average", async () => {
    const chartContext = withNetWorth("current_only", [{ x: "2026-02-26", y: money("750.00") }], true);
    const result = await executeCustomChart(chartContext, "house-123", { config: netWorthConfig, from: range.from, to: range.to });

    expect(result.data).toEqual([]);
    expect(result.totals).toEqual({ primary: 0 });
    expect(result.netWorth).toEqual({ status: "incomplete", asOf: null, value: null, change: null });
    expect(result).not.toHaveProperty("money");
  });

  it.each(["snapshots", "current_only"] as const)("rejects an in-range %s balance in a different currency", async historyCoverage => {
    const chartContext = withNetWorth(historyCoverage, [{ x: "2026-02-26", y: { amount: "8.00", currency: "USD" } }]);
    const result = executeCustomChart(chartContext, "house-123", { config: netWorthConfig, from: range.from, to: range.to });

    await expect(result).rejects.toMatchObject({ code: "MISSING_FX_RATE", context: { from: "USD", to: "ZMW" } });
  });

  it("returns only the named metric for a grouped breakdown", async () => {
    context.spending.getSpendingBreakdown.mockResolvedValue({
      total: money("3.00"),
      items: [{ label: "Food", entityId: "food", value: money("3.00") }],
    });
    const config = { name: "Spending", chartType: "bar", primaryMetric: "expenses", secondaryMetric: "income", groupBy: "category" };
    const result = await executeCustomChart(context, "house-123", { config, from: range.from, to: range.to });

    expect(result.data).toEqual([{ label: "Food", primary: 3, groupKey: "food" }]);
    expect(result.config.secondaryMetric).toBeUndefined();
    expect(result.totals.secondary).toBeUndefined();
  });

  it.each([[10, 10], [26, 25]])("averages only displayed groups when the breakdown supplied %i items", async (supplied, shown) => {
    const items = Array.from({ length: supplied }, (_, i) => ({
      label: `Group ${i + 1}`,
      entityId: `group-${i + 1}`,
      value: money(i === 0 ? "1.36" : i === 25 ? "0.25" : "1.23"),
    }));
    const grouped = {
      ...context,
      spending: { getSpendingBreakdown: vi.fn().mockResolvedValue({ total: money("31.13"), items }) },
    };
    const config = { name: "Groups", chartType: "bar", primaryMetric: "expenses", groupBy: "category" };
    const result = await executeCustomChart(grouped, "house-123", { config, from: range.from, to: range.to });

    expect(result.data).toHaveLength(shown);
    expect(result.data.at(-1)?.groupKey).toBe(`group-${shown}`);
    expect(result.totals).toMatchObject({ primary: 31.13, average: 1.24 });
    expect(result.money).toEqual({
      points: items.slice(0, shown).map(({ label, entityId, value }) => ({ label, groupKey: entityId, primary: value })),
      totals: { primary: money("31.13"), average: money("1.24") },
    });
  });
});
