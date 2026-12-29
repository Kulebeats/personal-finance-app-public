import { expect, it, vi } from "vitest";
import { getForecast, type AnalyticsForecastContext } from "../AnalyticsForecastRepository";

vi.mock("../../../db", () => ({ db: {} }));
vi.mock("../../../services/householdCalendarToday", async (original) => ({
  ...(await original<typeof import("../../../services/householdCalendarToday")>()),
  householdToday: async () => "2026-03-31",
}));

const HOUSEHOLD = "00000000-0000-4000-8000-000000000001";
const money = (amount: string) => ({ amount, currency: "ZMW" });

const monthEnds = ["2026-01-31", "2026-02-28", "2026-03-31"];

/** Three months on a straight line, so each prediction and both its bounds are exact. */
function context(amounts: string[]): AnalyticsForecastContext {
  return {
    getHouseholdCurrency: async () => "ZMW",
    netWorth: { getNetWorth: async () => ({ series: [{ data: amounts.map((amount, i) => ({ x: monthEnds[i], y: money(amount) })) }] }) },
    cashflow: {
      getCashflow: async () => ({
        series: amounts.map((amount) => ({ income: money(amount), expenses: money(amount), savings: money(amount) })),
      }),
    },
    spending: {},
  } as unknown as AnalyticsForecastContext;
}

const project = (metric: string, amounts: string[]) =>
  getForecast(context(amounts), HOUSEHOLD, { metric, projectionMonths: 2 }).then(({ projection }) => projection);

it.each(["net-worth", "net-savings"])("projects a negative %s below zero", async (metric) => {
  const [first, second] = await project(metric, ["-100.00", "-200.00", "-300.00"]);

  expect(first.predicted).toBeCloseTo(-400);
  expect(first.lowerBound).toBeCloseTo(-400);
  expect(first.upperBound).toBeCloseTo(-400);
  expect(second.predicted).toBeCloseTo(-500);
});

it("projects nothing from a net worth that leaves investments out", async () => {
  const ctx = context(["100.00"]);
  const valued = await ctx.netWorth.getNetWorth(HOUSEHOLD, { from: "2025-04-01", to: "2026-03-31" });
  ctx.netWorth.getNetWorth = async () => ({ ...valued, incomplete: true, omittedValuations: ["holdings"] });

  const { baseline, projection } = await getForecast(ctx, HOUSEHOLD, { metric: "net-worth", projectionMonths: 2 });

  expect(baseline.months).toBe(1);
  expect(projection).toEqual([]);
});

it.each(["income", "expenses"])("still stops a falling %s forecast at zero", async (metric) => {
  const [, second] = await project(metric, ["300.00", "200.00", "100.00"]);

  expect(second.predicted).toBe(0);
  expect(second.lowerBound).toBe(0);
  expect(second.upperBound).toBe(0);
});

it.each(["income", "expenses"])("clips only the negative part of a %s interval", async (metric) => {
  const [first] = await project(metric, ["0.00", "100.00", "0.00"]);

  expect(first.predicted).toBeCloseTo(100 / 3);
  expect(first.lowerBound).toBe(0);
  expect(first.upperBound).toBeGreaterThan(first.predicted);
});

it.each([
  ["income", "2025-03-01", "2026-02-28"],
  ["expenses", "2025-03-01", "2026-02-28"],
  ["net-savings", "2025-03-01", "2026-02-28"],
  ["savings", "2025-03-01", "2026-02-28"],
  ["net-worth", "2025-04-01", "2026-03-31"],
])("reads %s history from %s to %s", async (metric, from, to) => {
  const ctx = context(["1.00", "2.00", "3.00"]);
  const reader = metric === "net-worth" ? vi.spyOn(ctx.netWorth, "getNetWorth") : vi.spyOn(ctx.cashflow, "getCashflow");

  await getForecast(ctx, HOUSEHOLD, { metric, projectionMonths: 1 });

  expect(reader).toHaveBeenCalledExactlyOnceWith(HOUSEHOLD, expect.objectContaining({ from, to, interval: "month" }));
});
