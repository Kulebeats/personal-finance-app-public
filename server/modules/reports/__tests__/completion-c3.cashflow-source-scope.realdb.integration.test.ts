import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { holdings, householdMembers, investmentTransactions, securities, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

const merchantDay = "2026-10-15";
const custodyDay = "2026-10-16";
const missingIncomeDay = "2026-10-17";
const convertedDividendDay = "2026-10-18";
const debtRepaymentDay = "2026-10-19";
const forecastDay = "2026-10-22";
const unpricedCurrency = "BWP";
const money = (amount: string, currency = "ZMW") => ({ amount, currency });

function post(actor: SignedHousehold, path: string, body: object) {
  return request(actor.app).post(path).set(actor.headers).send(body);
}

function cashflow(actor: SignedHousehold, day: string, filters: Record<string, string> = {}) {
  return request(actor.app).get("/api/reports/cashflow").set(actor.headers)
    .query({ from: day, to: day, scope: "household", interval: "day", ...filters });
}

async function merchant(actor: SignedHousehold, name: string) {
  const response = await post(actor, "/api/merchants", { name }).expect(201);
  return response.body.data.merchant.id as string;
}

async function expenseCategory(actor: SignedHousehold, name: string) {
  const group = await post(actor, "/api/categories/groups", { name, type: "expenses" }).expect(201);
  const category = await post(actor, "/api/categories", {
    name, groupId: group.body.data.group.id, includeInBudget: false,
  }).expect(201);
  return category.body.data.category.id as string;
}

async function income(actor: SignedHousehold, accountId: string, date: string, amount: string, currency = "ZMW", merchantId?: string) {
  const response = await post(actor, "/api/transactions", {
    accountId, date, amount: money(amount, currency), merchantId, type: "income",
    name: "Synthetic cash income", idempotencyKey: randomUUID(),
  }).expect(201);
  return response.body.data.id as string;
}

function expectMissingRate(body: unknown, date: string, currency = unpricedCurrency) {
  expect(body).toMatchObject({
    success: false, error: { code: "MISSING_FX_RATE", details: { from: currency, to: "ZMW", date } },
  });
}

describe("C3 cashflow uses household-scoped sources and their actual rate needs", () => {
  let reader: SignedHousehold;
  let peer: SignedHousehold;
  let localAccount: string;
  let peerAccount: string;
  const securityId = randomUUID();
  const usdSecurityId = randomUUID();
  const custodySecurityId = randomUUID();
  const unratedCustodySecurityId = randomUUID();

  beforeAll(async () => {
    reader = await createSignedHousehold("c313-cash-a", "ZMW");
    peer = await createSignedHousehold("c313-cash-b", "ZMW");
    // Neither the signed foreign postings nor the stored XTS controls have an eligible quote.
    const { rows: quotes } = await db.execute(sql`
      SELECT 1 FROM public.household_fx_rate_overrides
      WHERE household_id = ${reader.householdId}::uuid AND from_currency IN (${unpricedCurrency}, 'XTS') AND to_currency = 'ZMW'
        AND effective_date <= ${forecastDay}::date AND valid_through >= ${merchantDay}::date
      UNION ALL
      SELECT 1 FROM public.fx_rates
      WHERE from_currency IN (${unpricedCurrency}, 'XTS') AND to_currency = 'ZMW' AND date <= ${forecastDay}::date
    `);
    expect(quotes).toEqual([]);
    localAccount = await insertAccount(reader);
    peerAccount = await insertAccount(peer);
  }, 30_000);

  afterAll(async () => {
    if (reader) await reader.cleanup();
    if (peer) await peer.cleanup();
    await db.delete(securities).where(inArray(securities.id, [securityId, usdSecurityId, custodySecurityId, unratedCustodySecurityId]));
  });

  it("scopes selected merchant cash and its rates for signed JSON and CSV", async () => {
    const selected = await merchant(reader, "Selected cashflow merchant");
    const unpriced = await merchant(reader, "Unpriced cashflow merchant");
    const foreign = await merchant(peer, "Other household cashflow merchant");
    const usd = await insertAccount(reader, { currency: "USD" });
    const unpricedAccount = await insertAccount(reader, { currency: unpricedCurrency });
    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date: merchantDay, validThrough: merchantDay,
    }).expect(201);
    await income(reader, usd, merchantDay, "3.20", "USD", selected);
    await income(reader, unpricedAccount, merchantDay, "11.00", unpricedCurrency, unpriced);
    await income(peer, peerAccount, merchantDay, "7.00", "ZMW", foreign);
    await db.insert(transactions).values({
      householdId: reader.householdId, accountId: localAccount, date: merchantDay, currency: "ZMW",
      ownerUserId: reader.userId, type: "income", name: "Synthetic legacy merchant reference", amount: "9.00", merchantId: foreign,
    });

    const included = await cashflow(reader, merchantDay, { merchantId: selected }).expect(200);
    expect(included.body.data).toMatchObject({
      totals: { income: money("8.00"), expenses: money("0.00"), debt: money("0.00"), savings: money("8.00") },
      metadata: { currencyMode: "mixed" },
    });
    const excluded = await cashflow(reader, merchantDay, { merchantId: foreign }).expect(200);
    expect(excluded.body.data).toMatchObject({ totals: { income: money("0.00") }, metadata: { currencyMode: "household" } });
    const peerView = await cashflow(peer, merchantDay, { merchantId: foreign }).expect(200);
    expect(peerView.body.data.totals.income).toEqual(money("7.00"));

    const input = {
      reportType: "cashflow", format: "csv", scope: "household", interval: "day",
      startDate: merchantDay, endDate: merchantDay,
    };
    const created = await post(reader, "/api/reports/exports", { ...input, merchantId: selected }).expect(200);
    expect(created.body.data).toMatchObject({ status: "completed", recordCount: 1 });
    const csv = await request(reader.app).get(`/api/reports/exports/${created.body.data.id}?download=true`)
      .set(reader.headers).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(csv.text, { columns: true })).toMatchObject([
      { periodStart: merchantDay, income: "8.00", expenses: "0.00", savings: "8.00", currency: "ZMW", dataType: "actual" },
    ]);
    const missing = await cashflow(reader, merchantDay, { merchantId: unpriced }).expect(422);
    expectMissingRate(missing.body, merchantDay);
    const failed = await post(reader, "/api/reports/exports", { ...input, merchantId: unpriced }).expect(422);
    expect(failed.body).toEqual(missing.body);
  });

  it("requires booked units only on cash and debt contributions in signed JSON and CSV", async () => {
    const date = "2026-10-26";
    const hidden = await insertAccount(reader, { hideTransactions: true });
    const credit = await insertAccount(reader, { type: "credit", isAsset: false });
    const visibleUnknown = randomUUID();
    const baseRow = { householdId: reader.householdId, ownerUserId: reader.userId, date, name: "Synthetic legacy cashflow" };
    await db.insert(transactions).values([
      { ...baseRow, accountId: localAccount, amount: "7.50", currency: "zmw", type: "expense" },
      { ...baseRow, accountId: hidden, amount: "600.00", currency: null, type: "expense" },
      { ...baseRow, accountId: localAccount, transferAccountId: credit, isTransferIn: false,
        amount: "300.00", currency: null, type: "transfer" },
    ]);

    const filters = { includePending: "false", includeTransfers: "true" };
    const input = { reportType: "cashflow", format: "csv", scope: "household", interval: "day", startDate: date,
      endDate: date, includePending: false, includeTransfers: true };
    const control = await cashflow(reader, date, filters).expect(200);
    expect(control.body.data).toMatchObject({
      totals: { expenses: money("7.50"), debt: money("0.00") },
      metadata: { currencyMode: "household" },
    });

    await db.insert(transactions).values({ ...baseRow, id: visibleUnknown, accountId: localAccount,
      amount: "20.00", currency: null, type: "expense" });
    const unavailable = { success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } };
    for (const response of [
      await cashflow(reader, date, filters).expect(422),
      await post(reader, "/api/reports/exports", input).expect(422),
    ]) {
      expect(response.body).toMatchObject(unavailable);
      expect(response.body).not.toHaveProperty("data");
      expect(response.body.error).not.toHaveProperty("details");
    }

    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date, validThrough: date,
    }).expect(201);
    await db.update(transactions).set({ currency: "USD" }).where(eq(transactions.id, visibleUnknown));
    const priced = await cashflow(reader, date, filters).expect(200);
    expect(priced.body.data).toMatchObject({
      totals: { expenses: money("57.50"), debt: money("0.00") },
      metadata: { currencyMode: "mixed" },
    });
    const exported = await post(reader, "/api/reports/exports", input).expect(200);
    const csv = await request(reader.app).get(`/api/reports/exports/${exported.body.data.id}?download=true`)
      .set(reader.headers).expect(200);
    expect(parse(csv.text, { columns: true })).toMatchObject([
      { expenses: "57.50", debt: "0.00", currency: "ZMW", dataType: "actual" },
    ]);

    await db.insert(transactions).values({ ...baseRow, accountId: credit, transferAccountId: localAccount,
      isTransferIn: true, amount: "30.00", currency: null, type: "transfer" });
    const debtRefusal = await cashflow(reader, date, { includeTransfers: "false" }).expect(422);
    expect(debtRefusal.body).toMatchObject(unavailable);
  });

  it("requires a booked unit on visible standalone income and ignores linked or inaccessible rows", async () => {
    const date = "2026-10-25";
    const custody = await insertAccount(reader, { type: "investment", hideTransactions: true });
    const cash = await income(reader, localAccount, date, "12.00");
    const visible = randomUUID();
    const standalone = { householdId: reader.householdId, accountId: custody, transactionDate: date, type: "interest" as const };
    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date, validThrough: date,
    }).expect(201);
    await db.insert(investmentTransactions).values([
      { ...standalone, id: visible, amount: "3.20", currency: "usd" },
      { ...standalone, amount: "750.00", currency: "U1D", linkedTransactionId: cash },
      { ...standalone, accountId: peerAccount, amount: "900.00", currency: "U1D" },
    ]);

    const report = await cashflow(reader, date).expect(200);
    expect(report.body.data).toMatchObject({
      totals: { income: money("20.00") },
      metadata: { currencyMode: "mixed" },
    });

    await db.update(investmentTransactions).set({ currency: "U1D" }).where(eq(investmentTransactions.id, visible));
    const response = await cashflow(reader, date).expect(422);
    expect(response.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
    expect(response.body).not.toHaveProperty("data");
    expect(response.body.error).not.toHaveProperty("details");
  });

  it("counts ordinary cash and standalone income only on their own custody and keeps flow exclusions", async () => {
    const linkedCash = await income(reader, localAccount, custodyDay, "20.00");
    const custody = await insertAccount(reader, { type: "investment", hideTransactions: true });
    const holdingId = randomUUID();
    await db.insert(securities).values({
      id: securityId, symbol: `CS${securityId.slice(0, 8)}`, name: "Synthetic cashflow security", type: "stock", currency: "ZMW",
    });
    await db.insert(holdings).values({ id: holdingId, householdId: reader.householdId, accountId: custody, securityId, quantity: "1.00000000" });
    await post(reader, "/api/investments/transactions", {
      accountId: custody, holdingId, securityId, transactionDate: custodyDay, type: "dividend", currency: "ZMW", amount: "3.25",
    }).expect(201);

    const transferFrom = await insertAccount(reader, { currency: unpricedCurrency });
    const transferTo = await insertAccount(reader, { currency: unpricedCurrency });
    const ownXts = await insertAccount(reader, { currency: "XTS" });
    const foreignXts = await insertAccount(peer, { currency: "XTS" });
    await stepUpSignedHousehold(reader);
    await post(reader, "/api/transactions/transfer", {
      fromAccountId: transferFrom, toAccountId: transferTo, amount: money("9.00", unpricedCurrency),
      date: custodyDay, name: "Synthetic same-currency movement", idempotencyKey: randomUUID(),
    }).expect(201);

    // Isolated legacy records cover mismatched custody and already booked cash.
    await db.insert(transactions).values({
      householdId: reader.householdId, accountId: peerAccount, date: custodyDay, currency: "ZMW",
      ownerUserId: reader.userId, name: "Synthetic legacy cash custody", type: "income", amount: "50.00",
    });
    await db.insert(investmentTransactions).values([
      { householdId: reader.householdId, accountId: peerAccount, transactionDate: custodyDay, type: "interest", currency: "ZMW", amount: "40.00" },
      { householdId: reader.householdId, accountId: foreignXts, transactionDate: custodyDay, type: "interest", currency: "XTS", amount: "30.00" },
      { householdId: reader.householdId, accountId: ownXts, transactionDate: custodyDay, type: "interest", currency: "XTS",
        amount: "20.00", linkedTransactionId: linkedCash },
      { householdId: reader.householdId, accountId: ownXts, transactionDate: missingIncomeDay, type: "interest", currency: "XTS", amount: "10.00" },
    ]);
    const report = await cashflow(reader, custodyDay, { includeTransfers: "false" }).expect(200);
    expect(report.body.data).toMatchObject({
      totals: { income: money("23.25"), expenses: money("0.00"), debt: money("0.00"), savings: money("23.25") },
      metadata: { currencyMode: "household" },
    });
    const withTransfer = await cashflow(reader, custodyDay, { includeTransfers: "true" }).expect(422);
    expectMissingRate(withTransfer.body, custodyDay);
    const unratedStandalone = await cashflow(reader, missingIncomeDay).expect(422);
    expectMissingRate(unratedStandalone.body, missingIncomeDay, "XTS");
  });

  it("marks a converted standalone dividend mixed and a noncontributing foreign repayment leg household", async () => {
    const custody = await insertAccount(reader, { type: "investment", currency: "USD" });
    const holdingId = randomUUID();
    await db.insert(securities).values({
      id: usdSecurityId, symbol: `CS${usdSecurityId.slice(0, 8)}`, name: "Synthetic USD cashflow security", type: "stock", currency: "USD",
    });
    await db.insert(holdings).values({
      id: holdingId, householdId: reader.householdId, accountId: custody, securityId: usdSecurityId, quantity: "1.00000000",
    });
    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date: convertedDividendDay, validThrough: debtRepaymentDay,
    }).expect(201);
    const dividend = await post(reader, "/api/investments/transactions", {
      accountId: custody, holdingId, securityId: usdSecurityId, transactionDate: convertedDividendDay,
      type: "dividend", currency: "USD", amount: "4.40",
    }).expect(201);
    expect(dividend.body.data).toMatchObject({ currency: "USD", linkedTransactionId: null, amountZmw: "11.00" });
    const converted = await cashflow(reader, convertedDividendDay).expect(200);
    expect(converted.body.data).toMatchObject({
      totals: { income: money("11.00"), savings: money("11.00") },
      metadata: { currencyMode: "mixed" },
    });

    const usdCash = await insertAccount(reader, { currency: "USD" });
    const debt = await insertAccount(reader, { type: "credit", isAsset: false });
    await stepUpSignedHousehold(reader);
    const repayment = await post(reader, "/api/transactions/transfer", {
      fromAccountId: usdCash, toAccountId: debt, amount: money("4.00", "USD"),
      date: debtRepaymentDay, fxRate: "2.50", name: "Synthetic repayment", idempotencyKey: randomUUID(),
    }).expect(201);
    expect(repayment.body.data).toMatchObject({
      outflow: { amount: money("4.00", "USD") }, inflow: { amount: money("10.00") },
    });
    const nativeDebt = await cashflow(reader, debtRepaymentDay, { includeTransfers: "true" }).expect(200);
    expect(nativeDebt.body.data).toMatchObject({
      totals: { income: money("0.00"), expenses: money("0.00"), savings: money("0.00"), debt: money("10.00") },
      metadata: { currencyMode: "household" },
    });
  });

  it("uses categorized household history and only its FX rates for a monthly forecast", async () => {
    const date = forecastDay;
    const categoryId = await expenseCategory(reader, "Reader forecast history");
    const peerCategoryId = await expenseCategory(peer, "Peer forecast history");
    const hiddenUsd = await insertAccount(reader, { currency: "USD", hideTransactions: true });
    const hiddenXts = await insertAccount(reader, { currency: "XTS", hideTransactions: true });
    const transferFrom = await insertAccount(reader, { currency: unpricedCurrency });
    const transferTo = await insertAccount(reader, { currency: unpricedCurrency });

    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date, validThrough: date,
    }).expect(201);
    for (const [accountId, amount] of [[localAccount, money("12.00")], [hiddenUsd, money("4.00", "USD")]] as const) {
      await post(reader, "/api/transactions", {
        accountId, date, type: "expense", categoryId, amount,
        name: "Synthetic categorized forecast expense", idempotencyKey: randomUUID(),
      }).expect(201);
    }

    const expense = {
      householdId: reader.householdId, ownerUserId: reader.userId, date, type: "expense" as const,
    };
    // Seed the pending row through the fixture to model imported history.
    await db.insert(transactions).values([
      { ...expense, accountId: localAccount, categoryId, currency: "ZMW", amount: "13.00",
        name: "Synthetic pending forecast expense", isPending: true, status: "pending" },
      { ...expense, accountId: localAccount, categoryId: peerCategoryId, currency: "ZMW", amount: "50.00",
        name: "Synthetic legacy category reference" },
      { ...expense, accountId: peerAccount, categoryId, currency: "ZMW", amount: "60.00",
        name: "Synthetic legacy account reference" },
      { ...expense, accountId: hiddenXts, currency: "XTS", amount: "7.00", name: "Synthetic uncategorized history" },
    ]);
    await stepUpSignedHousehold(reader);
    await post(reader, "/api/transactions/transfer", {
      fromAccountId: transferFrom, toAccountId: transferTo, amount: money("9.00", unpricedCurrency),
      date, name: "Synthetic transfer outside the forecast history", idempotencyKey: randomUUID(),
    }).expect(201);

    const forecast = (includeForecast = true) => cashflow(reader, date, {
      interval: "month", includeTransfers: "false", includePending: "false",
      includeForecast: String(includeForecast), forecastMonths: "1",
    });
    const exportForecast = () => post(reader, "/api/reports/exports", {
      reportType: "cashflow", format: "csv", scope: "household", interval: "month",
      startDate: date, endDate: date, includeForecast: true, forecastMonths: 1,
      includePending: false, includeTransfers: false,
    });
    const projection = await forecast().expect(200);
    expect(projection.body.data).toMatchObject({
      metadata: { forecastConfig: { dataSourcesUsed: ["averages"] } },
      series: [
        { periodStart: "2026-10-01", expenses: money("62.00") },
        { periodStart: "2026-11-01", isForecast: true, expenses: money("35.00") },
      ],
    });

    const created = await exportForecast().expect(200);
    expect(created.body.data).toMatchObject({ status: "completed", recordCount: 2 });
    const csv = await request(reader.app).get(`/api/reports/exports/${created.body.data.id}?download=true`)
      .set(reader.headers).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(csv.text, { columns: true })).toMatchObject([
      { periodStart: "2026-10-01", expenses: "62.00", currency: "ZMW", dataType: "actual" },
      { periodStart: "2026-11-01", expenses: "35.00", currency: "ZMW", dataType: "forecast" },
    ]);

    const forecastOnly = randomUUID();
    await db.insert(transactions).values({
      ...expense, id: forecastOnly, accountId: hiddenXts, categoryId, currency: null,
      amount: "8.00", name: "Synthetic forecast-only history",
    });
    const actuals = await forecast(false).expect(200);
    expect(actuals.body.data.series).toMatchObject([{ periodStart: "2026-10-01", expenses: money("62.00") }]);
    for (const currency of [null, "U1D"]) {
      await db.update(transactions).set({ currency }).where(eq(transactions.id, forecastOnly));
      for (const refused of [await forecast().expect(422), await exportForecast().expect(422)]) {
        expect(refused.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
        expect(refused.body).not.toHaveProperty("data");
        expect(refused.body.error).not.toHaveProperty("details");
      }
    }

    await db.update(transactions).set({ currency: "XTS" }).where(eq(transactions.id, forecastOnly));
    for (const missing of [await forecast().expect(422), await exportForecast().expect(422)]) {
      expectMissingRate(missing.body, date, "XTS");
      expect(missing.body).not.toHaveProperty("data");
    }

    await db.update(transactions).set({ currency: "usd" }).where(eq(transactions.id, forecastOnly));
    const priced = await forecast().expect(200);
    expect(priced.body.data.series).toMatchObject([
      { periodStart: "2026-10-01", expenses: money("62.00") },
      { periodStart: "2026-11-01", isForecast: true, expenses: money("55.00") },
    ]);
    const pricedExport = await exportForecast().expect(200);
    const pricedCsv = await request(reader.app).get(`/api/reports/exports/${pricedExport.body.data.id}?download=true`)
      .set(reader.headers).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(pricedCsv.text, { columns: true })).toMatchObject([
      { periodStart: "2026-10-01", expenses: "62.00", currency: "ZMW", dataType: "actual" },
      { periodStart: "2026-11-01", expenses: "55.00", currency: "ZMW", dataType: "forecast" },
    ]);
  });

  it("checks live holding custody for standalone investment income and its FX rates", async () => {
    const date = "2026-10-24";
    await db.insert(householdMembers).values({ householdId: reader.householdId, userId: peer.userId, role: "member" });
    const shared = await insertAccount(reader, { type: "investment", hideTransactions: true });
    const sharedXts = await insertAccount(reader, { type: "investment", currency: "XTS" });
    const privateCustody = await insertAccount(reader, {
      type: "investment", currency: "XTS", isPrivate: true, ownerUserId: peer.userId,
    });
    const deletedCustody = await insertAccount(reader, { type: "investment", deletedAt: new Date() });
    const foreignCustody = await insertAccount(peer, { type: "investment" });
    const visibleHolding = randomUUID(), privateHolding = randomUUID(), deletedHolding = randomUUID(), foreignHolding = randomUUID();

    await db.insert(securities).values([
      { id: custodySecurityId, symbol: `CS${custodySecurityId.slice(0, 8)}`, name: "Synthetic local holding custody", type: "stock", currency: "ZMW" },
      { id: unratedCustodySecurityId, symbol: `CS${unratedCustodySecurityId.slice(0, 8)}`, name: "Synthetic unrated holding custody", type: "stock", currency: "XTS" },
    ]);
    await db.insert(holdings).values([
      { id: visibleHolding, householdId: reader.householdId, accountId: shared, securityId: custodySecurityId, quantity: "1.00000000" },
      { id: privateHolding, householdId: reader.householdId, accountId: privateCustody, securityId: unratedCustodySecurityId, quantity: "1.00000000" },
      { id: deletedHolding, householdId: reader.householdId, accountId: deletedCustody, securityId: custodySecurityId, quantity: "1.00000000" },
      { id: foreignHolding, householdId: peer.householdId, accountId: foreignCustody, securityId: custodySecurityId, quantity: "1.00000000" },
    ]);

    await post(reader, "/api/investments/transactions", {
      accountId: shared, holdingId: visibleHolding, securityId: custodySecurityId,
      transactionDate: date, type: "dividend", currency: "ZMW", amount: "6.75",
    }).expect(201);

    // Legacy shapes exercise the stored source relationships independently of today's writer.
    const standalone = { householdId: reader.householdId, transactionDate: date, accountId: shared, currency: "ZMW", type: "interest" as const };
    await db.insert(investmentTransactions).values([
      { ...standalone, amount: "2.50" },
      { ...standalone, accountId: sharedXts, holdingId: privateHolding, securityId: unratedCustodySecurityId, currency: "XTS", amount: "25.00" },
      { ...standalone, holdingId: deletedHolding, securityId: custodySecurityId, type: "coupon", amount: "30.00" },
      { ...standalone, holdingId: foreignHolding, securityId: custodySecurityId, amount: "40.00" },
    ]);
    const report = await cashflow(reader, date).expect(200);
    expect(report.body.data).toMatchObject({
      totals: { income: money("9.25"), expenses: money("0.00"), savings: money("9.25") },
      metadata: { currencyMode: "household" },
    });
  });
});
