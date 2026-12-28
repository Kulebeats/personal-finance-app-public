import { parse } from "csv-parse/sync";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { households, investmentTransactions, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

const RANGE = { from: "2026-10-01", to: "2026-11-30" };
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
/** Midnight in Lusaka at the start of `date`; UTC is still on the day before. */
const startOf = (date: string) => new Date(new Date(`${date}T00:00:00Z`).getTime() - 2 * 60 * 60 * 1000);

/** What every reader of the same rows must agree on at one instant. */
interface Actuals { income: string; dividends: string; expenses: string; dates: string[] }

describe("VAL-04 a posting counts in reports only once its date arrives for the household", () => {
  let owner: SignedHousehold;

  const post = (path: string, body: object) => request(owner.app).post(path).set(owner.headers).send(body);
  const report = (path: string, query: object = {}) =>
    request(owner.app).get("/api/reports" + path).set(owner.headers).query({ ...RANGE, scope: "household", ...query });

  async function category(name: string, type: "income" | "expenses"): Promise<string> {
    const group = await post("/api/categories/groups", { name, type }).expect(201);
    const created = await post("/api/categories", { name, groupId: group.body.data.group.id, includeInBudget: false }).expect(201);
    return created.body.data.category.id;
  }

  const createExport = (reportType: "transactions" | "cashflow") => post("/api/reports/exports", {
    reportType, format: "csv", scope: "household", interval: "month", startDate: RANGE.from, endDate: RANGE.to,
  });

  async function csv(reportType: "transactions" | "cashflow"): Promise<Record<string, string>[]> {
    const created = await createExport(reportType).expect(200);
    const file = await request(owner.app).get(`/api/reports/exports/${created.body.data.id}?download=true`)
      .set(owner.headers).expect(200);
    return parse(file.text, { columns: true });
  }

  beforeEach(async () => {
    owner = await createSignedHousehold("val04-report-actuals", "ZMW");
    const { householdId, userId: ownerUserId } = owner;
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, householdId));
    const [accountId, foreignId] = [await insertAccount(owner), await insertAccount(owner, { currency: "XTS" })];
    const [income, expense] = [await category("Synthetic income", "income"), await category("Synthetic expense", "expenses")];
    const row = (date: string, type: "income" | "expense", amount: string, currency = "ZMW") => ({
      householdId, ownerUserId, accountId: currency === "XTS" ? foreignId : accountId,
      categoryId: type === "income" ? income : expense, name: "Synthetic dated posting", date, type, amount, currency,
    });
    await db.insert(transactions).values([
      row("2026-10-10", "income", "1000.00"), row("2026-10-21", "expense", "40.00"),
      row("2026-10-22", "expense", "7.00"), row("2026-10-22", "income", "500.00"),
      row("2026-11-05", "expense", "300.00"),
      row("2026-11-06", "expense", "8.00", "XTS"), // Has no rate: needed only from its own date.
    ]);
    await db.insert(investmentTransactions).values([["2026-10-21", "2.00"], ["2026-10-22", "3.00"]].map(([transactionDate, amount]) => (
      { householdId, accountId, transactionDate, type: "dividend" as const, currency: "ZMW", amount })));
    vi.spyOn(calendarClock, "now");
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await owner.cleanup();
  });

  async function expectActuals({ income, dividends, expenses, dates }: Actuals) {
    const [cash, spending, classified, sankey, drilldown] = [
      await report("/cashflow", { interval: "month" }).expect(200),
      await report("/spending/breakdown", { groupBy: "category" }).expect(200),
      await report("/expenses/classification").expect(200),
      await report("/sankey").expect(200),
      await report("/transactions", { sort: "date_asc" }).expect(200),
    ].map((response) => response.body.data);

    // The requested range is still what the reader is shown.
    for (const { range } of [cash, spending, classified, sankey]) expect(range).toMatchObject(RANGE);
    expect(cash.totals).toMatchObject({ income: zmw(dividends), expenses: zmw(expenses) });
    expect(spending.total).toEqual(zmw(expenses));
    expect(classified.total).toEqual(zmw(expenses));
    expect(sankey.totals).toMatchObject({ income: zmw(income), expenses: zmw(expenses) });
    expect(drilldown.items.map((item: { date: string }) => item.date)).toEqual(dates);

    expect((await csv("transactions")).map(({ date }) => date).sort()).toEqual(dates);
    expect((await csv("cashflow")).map((month) => [month.periodStart, month.income, month.expenses])).toEqual(
      cash.series.map((point: { periodStart: string; income: { amount: string }; expenses: { amount: string } }) =>
        [point.periodStart, point.income.amount, point.expenses.amount]));
  }

  it("adds each posting on its own date, within a started month and across a month boundary", async () => {
    vi.mocked(calendarClock.now).mockReturnValue(startOf("2026-10-21"));
    await expectActuals({ income: "1000.00", dividends: "1002.00", expenses: "40.00", dates: ["2026-10-10", "2026-10-21"] });

    vi.mocked(calendarClock.now).mockReturnValue(startOf("2026-10-22"));
    const october = ["2026-10-10", "2026-10-21", "2026-10-22", "2026-10-22"];
    await expectActuals({ income: "1500.00", dividends: "1505.00", expenses: "47.00", dates: october });

    vi.mocked(calendarClock.now).mockReturnValue(startOf("2026-11-05"));
    await expectActuals({ income: "1500.00", dividends: "1505.00", expenses: "347.00", dates: [...october, "2026-11-05"] });
  }, 30_000);

  it("keeps a later posting in the started month out of the forecast averages", async () => {
    vi.mocked(calendarClock.now).mockReturnValue(startOf("2026-10-21"));
    const { body } = await report("/cashflow", { interval: "month", includeForecast: "true", forecastMonths: "1" }).expect(200);
    expect(body.data.series.filter((point: { isForecast?: boolean }) => point.isForecast)).toMatchObject([
      { periodStart: "2026-12-01", income: zmw("1000.00"), expenses: zmw("40.00") },
    ]);
  }, 30_000);

  it("keeps one household date for the actuals and the averages when midnight passes during a forecast", async () => {
    // The clock reaches October 22 right after its first reading; that day's postings must stay out of both parts.
    vi.mocked(calendarClock.now).mockReturnValue(startOf("2026-10-22")).mockReturnValueOnce(startOf("2026-10-21"));
    const { body } = await report("/cashflow", { interval: "month", includeForecast: "true", forecastMonths: "1" }).expect(200);
    expect(body.data.totals).toMatchObject({ income: zmw("1002.00"), expenses: zmw("40.00") });
    expect(body.data.series.filter((point: { isForecast?: boolean }) => point.isForecast)).toMatchObject([
      { periodStart: "2026-12-01", income: zmw("1000.00"), expenses: zmw("40.00") },
    ]);
  }, 30_000);

  it("asks for a posting's rate from its own date, in every reader", async () => {
    vi.mocked(calendarClock.now).mockReturnValue(startOf("2026-11-06"));
    const refusals = [
      await report("/cashflow", { interval: "month" }), await report("/spending/breakdown", { groupBy: "category" }),
      await report("/expenses/classification"), await report("/sankey"), await report("/transactions"),
      await createExport("transactions"), await createExport("cashflow"),
    ];
    for (const { status, body } of refusals) {
      expect(status, JSON.stringify(body)).toBe(422);
      expect(body.error).toMatchObject({ code: "MISSING_FX_RATE", details: { from: "XTS", to: "ZMW", date: "2026-11-06" } });
    }
  }, 30_000);
});
