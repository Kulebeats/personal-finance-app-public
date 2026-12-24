import { budgetPeriods, budgets, householdMembers, households, recurringTransactions } from "@shared/schema";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportsCashflowQuerySchema } from "../../../modules/reports/reports.validation";
import { calendarClock } from "../../../services/householdCalendarToday";
import { CashflowReportRepository } from "../CashflowReportRepository";

const database = vi.hoisted(() => ({ execute: vi.fn(), select: vi.fn(), transaction: vi.fn() }));
vi.mock("../../../db", () => ({ db: database }));

const HOUSEHOLD = "00000000-0000-4000-8000-000000000034";
const USER = "00000000-0000-4000-8000-000000000001";
const CURRENCY = "ZMW";
const dialect = new PgDialect();

const elapsedActivity = [
  { date: "2026-08-10", income: 900, expenses: 90 },
  { date: "2026-10-10", income: 600, expenses: 60 },
];
const novemberActivity = { date: "2026-11-15", income: 3000, expenses: 600 };
type Activity = typeof novemberActivity;
type DateBound = { operator: ">=" | "<=" | "<"; parameter: number; date: string };
type CashRead = {
  kind: "actual cash" | "actual FX guard" | "forecast category totals" | "forecast FX guard" | "forecast booked-unit guard";
  dateBounds: DateBound[];
  selectedDates: string[];
};

function selectFrom(table: unknown, forecastRows?: ReadonlyMap<unknown, readonly unknown[]>) {
  const rows = table === households
    ? [{ currency: CURRENCY, timeZone: "Africa/Lusaka" }]
    : table === householdMembers
      ? [{ householdId: HOUSEHOLD, userId: USER, role: "owner" }]
      : forecastRows?.get(table) ?? [];
  if (
    table !== households && table !== householdMembers && table !== budgets &&
    table !== recurringTransactions && !forecastRows?.has(table)
  ) {
    throw new Error("Unexpected select table in NEW-34 cutoff fixture");
  }
  const result = Promise.resolve(rows);
  const where = () => Object.assign(result, { limit: () => result, orderBy: () => result });
  return { where, leftJoin: () => ({ where }) };
}

// Read the parameter indexes from the rendered predicates. FX, account and
// household parameters can change their positions, so they are never hardcoded.
function readDateBounds(sql: string, params: ReadonlyArray<unknown>): DateBound[] {
  const bounds: DateBound[] = [];
  for (const [, operator, index] of sql.matchAll(/\bt\.date\s*(>=|<=|<)\s*\$(\d+)\s*::date\b/gi)) {
    const parameter = Number(index);
    const date = params[parameter - 1];
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error("Expected an ISO calendar string for SQL date parameter $" + parameter);
    }
    bounds.push({ operator: operator as DateBound["operator"], parameter, date });
  }
  if (!bounds.some(({ operator }) => operator === ">=") || !bounds.some(({ operator }) => operator !== ">=")) {
    throw new Error("Unsupported SQL date bounds in NEW-34 cutoff fixture: " + sql);
  }
  return bounds;
}

function readActivity(
  kind: CashRead["kind"],
  sql: string,
  params: ReadonlyArray<unknown>,
  activity: readonly Activity[],
  reads: CashRead[],
) {
  const dateBounds = readDateBounds(sql, params);
  const selected = activity.filter(({ date }) => dateBounds.every((bound) => {
    switch (bound.operator) {
      case ">=": return date >= bound.date;
      case "<=": return date <= bound.date;
      case "<": return date < bound.date;
    }
  }));
  reads.push({ kind, dateBounds, selectedDates: selected.map(({ date }) => date) });
  return selected;
}

function execute(statement: SQL, activity: readonly Activity[], reads: CashRead[]) {
  const { sql, params } = dialect.sqlToQuery(statement);
  const normalized = sql.trim().toLowerCase();

  if (normalized.startsWith("with report_currencies as")) {
    const kind = normalized.includes('join "categories"') ? "forecast FX guard" : "actual FX guard";
    readActivity(kind, sql, params, activity, reads);
    return { rows: [] };
  }
  if (normalized.includes("as has_foreign_currency")) {
    if (normalized.includes('join "categories"')) {
      readActivity("forecast booked-unit guard", sql, params, activity, reads);
    }
    return { rows: [{ has_foreign_currency: false, has_unknown_unit: false }] };
  }
  if (normalized.includes("as category_id") && normalized.includes("as total")) {
    const selected = readActivity("forecast category totals", sql, params, activity, reads);
    const totals = selected.reduce((sum, row) => ({
      income: sum.income + row.income,
      expenses: sum.expenses + row.expenses,
    }), { income: 0, expenses: 0 });
    return { rows: [
      { category_id: "00000000-0000-4000-8000-000000000101", category_name: "Salary", type: "income", total: totals.income.toFixed(2) },
      { category_id: "00000000-0000-4000-8000-000000000102", category_name: "Food", type: "expense", total: totals.expenses.toFixed(2) },
    ] };
  }
  if (normalized.includes("as period_start") && normalized.includes("as expenses")) {
    const selected = readActivity("actual cash", sql, params, activity, reads);
    return { rows: selected.map(({ date, income, expenses }) => ({
      period_start: date.slice(0, 7) + "-01",
      income: income.toFixed(2),
      expenses: expenses.toFixed(2),
      debt: "0.00",
    })) };
  }
  if (normalized.includes("as period_start") && normalized.includes('from "investment_transactions"')) {
    return { rows: [] };
  }
  throw new Error("Unexpected SQL in NEW-34 cutoff fixture: " + sql);
}

const zmw = (amount: string) => ({ amount, currency: CURRENCY });
type Cashflow = Awaited<ReturnType<CashflowReportRepository["getCashflowWithForecast"]>>;

function januaryProjection(report: Cashflow) {
  const point = report.series.find((row) => row.isForecast && row.periodStart === "2027-01-01");
  return point && { income: point.income, expenses: point.expenses, savings: point.savings };
}

async function run(
  activity: readonly Activity[],
  range = { from: "2026-08-01", to: "2026-12-31" },
) {
  const reads: CashRead[] = [];
  database.execute.mockImplementation(async (statement: SQL) => execute(statement, activity, reads));
  const repository = new CashflowReportRepository();
  const report = await repository.getCashflowWithForecast(HOUSEHOLD, {
    ...reportsCashflowQuerySchema.parse({
      ...range, interval: "month", includeForecast: true, forecastMonths: 1,
    }),
    userId: USER,
  });
  return { report, reads };
}

describe("NEW-34 cash-flow forecast history cutoff", () => {
  beforeEach(() => {
    // October 20 in Lusaka. All October activity here has already occurred.
    // September's missing activity is an elapsed zero.
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-10-19T22:30:00Z"));
    database.select.mockImplementation(() => ({ from: selectFrom }));
    database.transaction.mockImplementation((read: (tx: typeof database) => Promise<unknown>) => read(database));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    database.execute.mockReset();
    database.select.mockReset();
  });

  it("includes November in actuals and guards FX for forecast history only through elapsed months", async () => {
    const { report, reads } = await run([...elapsedActivity, novemberActivity]);
    const novemberActual = report.series.find((row) => !row.isForecast && row.periodStart === "2026-11-01");
    expect(novemberActual).toMatchObject({ income: zmw("3000.00"), expenses: zmw("600.00") });
    expect(report).toMatchObject({
      range: { elapsedPeriods: 3 },
      elapsedTotals: { income: zmw("1500.00"), expenses: zmw("150.00") },
    });

    // All synthetic rows use the base currency. The independently asserted
    // oracle is the rendered date selection feeding the currency checks.
    const evidence = "Rendered currency-check dates and selected fixture rows: " + JSON.stringify(reads);
    const elapsedDates = elapsedActivity.map(({ date }) => date);
    const actualGuardDates = reads.filter(({ kind }) => kind === "actual FX guard").map((read) => read.selectedDates);
    const forecastGuardDates = reads.filter(({ kind }) => kind === "forecast FX guard").map((read) => read.selectedDates);
    const bookedUnitGuardDates = reads.filter(({ kind }) => kind === "forecast booked-unit guard").map((read) => read.selectedDates);
    expect(actualGuardDates, evidence).toEqual([[...elapsedDates, novemberActivity.date]]);
    expect(forecastGuardDates, evidence).toEqual([elapsedDates]);
    expect(bookedUnitGuardDates, evidence).toEqual([elapsedDates]);
  });

  it("keeps November amounts out of January's historical forecast", async () => {
    const before = await run(elapsedActivity);
    const after = await run([...elapsedActivity, novemberActivity]);
    const novemberActual = after.report.series.find((row) => !row.isForecast && row.periodStart === "2026-11-01");
    expect(novemberActual).toMatchObject({ income: zmw("3000.00"), expenses: zmw("600.00") });
    for (const { report } of [before, after]) {
      expect(report.range.elapsedPeriods).toBe(3);
      expect(report.metadata?.forecastConfig?.dataSourcesUsed).toEqual(["averages"]);
    }

    // The request, clock and denominator are identical across these two calls.
    // Even with an elapsed divisor of 3, the November-inclusive numerator
    // yields 4500 / 3 = 1500 income and 750 / 3 = 250 expenses.
    const evidence = "Rendered date bindings and selected fixture rows: " + JSON.stringify(after.reads);
    expect(januaryProjection(after.report), evidence).toEqual(januaryProjection(before.report));
    expect(januaryProjection(after.report)).toEqual({
      income: zmw("500.00"), expenses: zmw("50.00"), savings: zmw("450.00"),
    });
  });

  it("skips forecast history for a wholly future range and still applies the January budget", async () => {
    const budgetId = "00000000-0000-4000-8000-000000000103";
    const forecastRows = new Map<unknown, readonly unknown[]>([
      [budgets, [{
        id: budgetId,
        categoryId: "00000000-0000-4000-8000-000000000102",
        categoryName: "Food",
        amount: "80.00",
        currency: CURRENCY,
        period: "monthly",
      }]],
      [budgetPeriods, [{ budgetId, startDate: "2027-01-01", budgetAmount: "125.00", currency: CURRENCY }]],
    ]);
    database.select.mockImplementation(() => ({ from: (table: unknown) => selectFrom(table, forecastRows) }));

    // Both report months are ahead of October 20 on the household calendar.
    const { report, reads } = await run([novemberActivity], { from: "2026-11-01", to: "2026-12-31" });
    const booked = { income: zmw("3000.00"), expenses: zmw("600.00"), savings: zmw("2400.00") };
    const novemberActual = report.series.find((row) => !row.isForecast && row.periodStart === "2026-11-01");
    expect(novemberActual).toMatchObject(booked);
    expect(report).toMatchObject({
      range: { elapsedPeriods: 0 },
      totals: booked,
      elapsedTotals: { income: zmw("0.00"), expenses: zmw("0.00"), savings: zmw("0.00") },
    });

    const january = januaryProjection(report);
    // The January override contributes even when there is no eligible history.
    expect(january?.expenses).toEqual(zmw("125.00"));

    const historyReads = reads.filter(({ kind }) => kind.startsWith("forecast"));
    expect({
      historyReads,
      january,
      sources: report.metadata?.forecastConfig?.dataSourcesUsed,
    }).toEqual({
      historyReads: [],
      january: { income: zmw("0.00"), expenses: zmw("125.00"), savings: zmw("-125.00") },
      sources: ["budgets"],
    });
  });
});
