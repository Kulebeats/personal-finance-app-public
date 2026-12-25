import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportsCashflowResponse } from "@shared/reports";
import { budgets, households, recurringTransactions, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

const money = (amount: string) => ({ amount, currency: "ZMW" });

function post(actor: SignedHousehold, path: string, body: object) {
  return request(actor.app).post(path).set(actor.headers).send(body);
}

async function category(actor: SignedHousehold, name: string, type: "income" | "expenses"): Promise<string> {
  const group = await post(actor, "/api/categories/groups", { name, type }).expect(201);
  const response = await post(actor, "/api/categories", {
    name, groupId: group.body.data.group.id, includeInBudget: false,
  }).expect(201);
  return response.body.data.category.id as string;
}

function expectMissingRate(body: unknown, date: string) {
  expect(body).toMatchObject({
    success: false, error: { code: "MISSING_FX_RATE", details: { from: "XTS", to: "ZMW", date } },
  });
}

describe("NEW-34 signed cash-flow forecast at the household month boundary", () => {
  const from = "2026-08-01";
  const to = "2026-11-30";
  const futureDay = "2026-11-01";
  const forecastStart = "2026-12-01";
  const beforeMidnight = new Date("2026-10-31T21:59:59Z");
  const afterMidnight = new Date("2026-10-31T22:00:00Z");
  const totals = (income: string, expenses: string, savings: string) => ({
    income: money(income), expenses: money(expenses), savings: money(savings),
  });
  const startedRows = [
    { periodStart: "2026-08-01", ...totals("900.00", "90.00", "810.00") },
    { periodStart: "2026-09-01", ...totals("0.00", "0.00", "0.00") },
    { periodStart: "2026-10-01", ...totals("600.00", "60.00", "540.00") },
  ];
  // VAL-04: the posted November entries count only once their date arrives.
  const beforeRows = [...startedRows, { periodStart: futureDay, ...totals("0.00", "0.00", "0.00") }];
  const afterRows = [...startedRows, { periodStart: futureDay, ...totals("3000.00", "600.00", "2400.00") }];
  const beforeElapsed = totals("1500.00", "150.00", "1350.00");
  const allActuals = totals("4500.00", "750.00", "3750.00");
  const beforeForecast = totals("500.00", "50.00", "450.00");
  const afterForecast = totals("1125.00", "187.50", "937.50");
  let actor: SignedHousehold | undefined;
  let expenseCategoryId: string;

  beforeEach(async () => {
    const owner = await createSignedHousehold("new34-forecast-boundary", "ZMW");
    actor = owner;
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, owner.householdId));
    const visible = await insertAccount(owner);
    expenseCategoryId = await category(owner, "Synthetic forecast expenses", "expenses");
    const incomeCategoryId = await category(owner, "Synthetic forecast income", "income");

    // September has elapsed without postings. Each November entry is dated
    // the first day of the month to isolate the across-month boundary.
    for (const [date, cashIn, cashOut] of [
      ["2026-08-10", "900.00", "90.00"], ["2026-10-10", "600.00", "60.00"], [futureDay, "3000.00", "600.00"],
    ]) {
      for (const [type, categoryId, amount] of [
        ["income", incomeCategoryId, cashIn], ["expense", expenseCategoryId, cashOut],
      ]) {
        await post(owner, "/api/transactions", {
          accountId: visible, name: "Synthetic forecast " + type, type, categoryId, date,
          amount: money(amount), idempotencyKey: randomUUID(),
        }).expect(201);
      }
    }
    const [budgetInputs, recurringInputs] = await Promise.all([
      db.select({ id: budgets.id }).from(budgets).where(eq(budgets.householdId, owner.householdId)),
      db.select({ id: recurringTransactions.id }).from(recurringTransactions)
        .where(eq(recurringTransactions.householdId, owner.householdId)),
    ]);
    expect({ budgetInputs, recurringInputs }).toEqual({ budgetInputs: [], recurringInputs: [] });
  }, 30_000);

  afterEach(async () => {
    await actor?.cleanup();
    actor = undefined;
  });

  function ownerFixture() {
    if (!actor) throw new Error("Expected NEW-34 signed household");
    return actor;
  }

  function monthly(owner: SignedHousehold, withForecast: boolean) {
    return request(owner.app).get("/api/reports/cashflow").set(owner.headers).query({
      from, to, scope: "household", interval: "month", includePending: "false", includeTransfers: "false",
      includeForecast: String(withForecast), forecastMonths: "1",
    });
  }

  function exportForecast(owner: SignedHousehold) {
    return post(owner, "/api/reports/exports", {
      reportType: "cashflow", format: "csv", scope: "household", interval: "month",
      startDate: from, endDate: to, includeForecast: true, forecastMonths: 1,
      includePending: false, includeTransfers: false,
    });
  }

  function fetchDownload(owner: SignedHousehold, exportId: string) {
    return request(owner.app).get("/api/reports/exports/" + exportId + "?download=true").set(owner.headers);
  }

  function expectCsv(created: unknown, csv: request.Response | undefined) {
    expect(created).toMatchObject({ success: true, data: { status: "completed", recordCount: 5 } });
    if (!csv) throw new Error("Expected a signed Cash Flow CSV download response");
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    return parse(csv.text, { columns: true }) as Record<string, string>[];
  }

  async function download(owner: SignedHousehold, created: { data: { id: string } }) {
    return expectCsv(created, await fetchDownload(owner, created.data.id));
  }

  function expectActuals(report: ReportsCashflowResponse, elapsedPeriods: number, elapsed: typeof beforeElapsed, rows: typeof afterRows) {
    expect(report.range).toEqual({ from, to, interval: "month", baseCurrency: "ZMW", elapsedPeriods });
    expect(report.totals).toMatchObject(elapsed);
    expect(report.elapsedTotals).toEqual(elapsed);
    expect(report.series.filter((point) => !point.isForecast)).toMatchObject(rows);
  }

  function expectForecast(report: ReportsCashflowResponse, csv: Record<string, string>[], expected: typeof beforeForecast, rows: typeof afterRows) {
    expect(report.metadata?.forecastConfig).toEqual({ enabled: true, horizonMonths: 1, dataSourcesUsed: ["averages"] });
    const csvMoney = ({ periodStart, income, expenses, savings }: typeof afterRows[number], dataType: string) =>
      ({ periodStart, income: income.amount, expenses: expenses.amount, savings: savings.amount, currency: "ZMW", dataType });
    expect({ json: report.series, csv }).toMatchObject({
      json: [...rows, { periodStart: forecastStart, isForecast: true, ...expected }],
      csv: [
        ...rows.map((row) => csvMoney(row, "actual")),
        csvMoney({ periodStart: forecastStart, ...expected }, "forecast"),
      ],
    });
  }

  it("counts a future posting only from its date and averages only started household months in signed JSON and CSV", async () => {
    const owner = ownerFixture();
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(beforeMidnight);
    try {
      const before = await monthly(owner, true).expect(200);
      const beforeCsv = await download(owner, (await exportForecast(owner).expect(200)).body);
      clock.mockReturnValue(afterMidnight);
      const after = await monthly(owner, true).expect(200);
      const afterCsv = await download(owner, (await exportForecast(owner).expect(200)).body);

      expect(before.body.success).toBe(true);
      expect(after.body.success).toBe(true);
      expectActuals(before.body.data, 3, beforeElapsed, beforeRows);
      expectActuals(after.body.data, 4, allActuals, afterRows);
      expectForecast(after.body.data, afterCsv, afterForecast, afterRows);
      expectForecast(before.body.data, beforeCsv, beforeForecast, beforeRows);
    } finally {
      clock.mockRestore();
    }
  }, 30_000);

  it("starts requiring the hidden categorized row's dated FX when its household month begins", async () => {
    const owner = ownerFixture();
    const hiddenAccount = await insertAccount(owner, { currency: "XTS", hideTransactions: true });
    await db.insert(transactions).values({
      householdId: owner.householdId, ownerUserId: owner.userId, accountId: hiddenAccount,
      categoryId: expenseCategoryId, name: "Synthetic unpriced November history",
      type: "expense", date: futureDay, currency: "XTS", amount: "8.00",
    });
    const { rows: quoteCandidates } = await db.execute(sql`
      SELECT 1 FROM public.household_fx_rate_overrides
      WHERE household_id = ${owner.householdId}::uuid AND from_currency = 'XTS' AND to_currency = 'ZMW'
        AND effective_date <= ${futureDay}::date AND valid_through >= ${futureDay}::date
      UNION ALL
      SELECT 1 FROM public.provider_fx_quotes
      WHERE from_currency = 'XTS' AND to_currency = 'ZMW'
        AND effective_date <= ${futureDay}::date AND valid_through >= ${futureDay}::date
    `);
    expect(quoteCandidates, "no household or shared quote is eligible for the fixture row").toEqual([]);

    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(beforeMidnight);
    try {
      const beforeActual = await monthly(owner, false).expect(200);
      const before = await monthly(owner, true);
      const beforeExport = await exportForecast(owner);
      const beforeExportId: unknown = beforeExport.body?.data?.id;
      // The download regenerates the CSV, so capture it before moving the clock.
      const beforeCsv = beforeExport.status === 200 && typeof beforeExportId === "string" && beforeExportId !== ""
        ? await fetchDownload(owner, beforeExportId)
        : undefined;

      clock.mockReturnValue(afterMidnight);
      const afterActual = await monthly(owner, false).expect(200);
      const after = await monthly(owner, true).expect(422);
      const afterExport = await exportForecast(owner).expect(422);

      expect(beforeActual.body.success).toBe(true);
      expect(afterActual.body.success).toBe(true);
      expectActuals(beforeActual.body.data, 3, beforeElapsed, beforeRows);
      expectActuals(afterActual.body.data, 4, allActuals, afterRows);
      expect(beforeActual.body.data.series).toHaveLength(afterRows.length);
      expect(afterActual.body.data.series).toHaveLength(afterRows.length);
      expectMissingRate(after.body, futureDay);
      expectMissingRate(afterExport.body, futureDay);

      expect({
        json: { status: before.status, error: before.body.error },
        csv: { status: beforeExport.status, error: beforeExport.body.error },
      }).toEqual({ json: { status: 200, error: undefined }, csv: { status: 200, error: undefined } });
      expect(before.body.success).toBe(true);
      expectActuals(before.body.data, 3, beforeElapsed, beforeRows);
      expectForecast(before.body.data, expectCsv(beforeExport.body, beforeCsv), beforeForecast, beforeRows);
    } finally {
      clock.mockRestore();
    }
  }, 30_000);
});
