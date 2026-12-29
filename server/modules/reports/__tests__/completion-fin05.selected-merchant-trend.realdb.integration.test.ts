import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReportsSpendingBreakdownResponse, ReportsSpendingTrendResponse } from "@shared/reports";
import { grzBonds, grzBondPayments, householdFxRateOverrides, householdMembers, transactions, transactionSplits, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db } from "../../../db";
import { resolvedDatedFlowFxRate } from "../../../repositories/fx/resolvedFxRate";

const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const window = (from: string, to = from) => ({ from, to });
const get = (actor: SignedHousehold, route: string, query: Record<string, string>) =>
  request(actor.app).get(`/api/reports/${route}`).set(actor.headers).query({ scope: "household", ...query });
const post = (actor: SignedHousehold, path: string, body: object) => request(actor.app).post(path).set(actor.headers).send(body);
const trendRequest = (actor: SignedHousehold, dates: ReturnType<typeof window>, merchantId?: string, filters: Record<string, string> = {}) =>
  get(actor, "spending/trend", { ...dates, interval: "day", compare: "none", ...(merchantId && { merchantId }), ...filters });
const breakdownRequest = (actor: SignedHousehold, dates: ReturnType<typeof window>, merchantId?: string, filters: Record<string, string> = {}) =>
  get(actor, "spending/breakdown", { ...dates, groupBy: "merchant", ...(merchantId && { merchantId }), ...filters });
async function trend(actor: SignedHousehold, dates: ReturnType<typeof window>, merchantId?: string, filters?: Record<string, string>) {
  return (await trendRequest(actor, dates, merchantId, filters).expect(200)).body.data as ReportsSpendingTrendResponse;
}
async function breakdown(actor: SignedHousehold, dates: ReturnType<typeof window>, merchantId?: string, filters?: Record<string, string>) {
  return (await breakdownRequest(actor, dates, merchantId, filters).expect(200)).body.data as ReportsSpendingBreakdownResponse;
}

type Split = { amount: string; merchantId?: string };
async function purchase(actor: SignedHousehold, accountId: string, date: string, merchantId: string,
  amount: string, splits?: Split[], currency = "ZMW") {
  const response = await post(actor, "/api/transactions", {
    accountId, date, type: "expense", name: "Synthetic selected-trend purchase", idempotencyKey: randomUUID(),
    merchantId, amount: money(amount, currency),
    ...(splits && { splits: splits.map(split => ({ ...split, amount: money(split.amount, currency) })) }),
  }).expect(201);
  return response.body.data.id as string;
}

async function createMerchant(actor: SignedHousehold, name: string) {
  return (await post(actor, "/api/merchants", { name }).expect(201)).body.data.merchant.id as string;
}

async function legacy(actor: SignedHousehold, accountId: string, date: string, merchantId: string,
  amount: string, overrides: Partial<typeof transactions.$inferInsert> = {}) {
  const [row] = await db.insert(transactions).values({ householdId: actor.householdId, ownerUserId: actor.userId,
    name: "Synthetic legacy selected-trend posting", accountId, date, merchantId, amount, currency: "ZMW", type: "expense", ...overrides,
  }).returning({ id: transactions.id });
  return row.id;
}

const point = (date: string, current: string, previous?: string) => ({ date, current: money(current),
  ...(previous !== undefined && { previous: money(previous) }),
});
function expectUnavailable(response: request.Response) {
  expect(response.status).toBe(422);
  expect(response.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
  expect(response.body.error.details).toBeUndefined();
  expect(response.body.data).toBeUndefined();
}

async function expectMissingRateFixture(actor: SignedHousehold, currency: string, date: string) {
  const quote = await db.execute<{ rate: string | null }>(sql`
    SELECT ${resolvedDatedFlowFxRate(actor.householdId, sql`${currency}::text`, "ZMW", sql`${date}::date`)} AS rate
  `);
  expect(quote.rows).toEqual([{ rate: null }]);
}

describe("NEW-34 signed selected merchant trend uses effective spending entries", () => {
  let owner: SignedHousehold, peer: SignedHousehold;
  let cash: string, a: string, b: string, untouched: string;
  const localMember = randomUUID();
  beforeAll(async () => {
    owner = await createSignedHousehold("selected-trend", "ZMW");
    peer = await createSignedHousehold("selected-trend-peer", "ZMW");
    const username = `selected-trend-member-${localMember}`;
    const passwordHash = await hashPassword(randomUUID());
    await db.transaction(async tx => {
      await tx.insert(users).values({ id: localMember, username, email: `${username}@example.invalid`, passwordHash, emailVerified: true });
      await tx.insert(householdMembers).values({ householdId: owner.householdId, userId: localMember, role: "member" });
    });
    cash = await insertAccount(owner, { balance: "5000.00", initialBalance: "5000.00" });
    a = await createMerchant(owner, "Synthetic selected merchant A");
    b = await createMerchant(owner, "Synthetic selected merchant B");
    untouched = await createMerchant(owner, "Synthetic untouched merchant");
  }, 30_000);

  afterAll(async () => {
    try {
      if (owner) await owner.cleanup(async () => {
        const bonds = db.select({ id: grzBonds.id }).from(grzBonds).where(eq(grzBonds.householdId, owner.householdId));
        await db.delete(grzBondPayments).where(inArray(grzBondPayments.bondId, bonds));
        await db.delete(grzBonds).where(eq(grzBonds.householdId, owner.householdId));
        await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.householdId, owner.householdId));
      }, true);
    } finally {
      try {
        if (peer) await peer.cleanup(undefined, true);
      } finally {
        await db.delete(users).where(eq(users.id, localMember));
      }
    }
  });

  it("assigns full and partial splits to their actual merchants in both periods, with zero days", async () => {
    const [first, zero, last] = ["2026-02-10", "2026-02-11", "2026-02-12"];
    const dates = window(first, last);
    const prior = window("2026-02-07", "2026-02-09");
    await purchase(owner, cash, first, a, "50.00", [{ merchantId: a, amount: "10.00" }, { merchantId: b, amount: "40.00" }]);
    const inherited = await purchase(owner, cash, last, b, "30.00", [{ amount: "7.00" }, { merchantId: a, amount: "23.00" }]);
    expect(await db.select({ merchantId: transactionSplits.merchantId, amount: transactionSplits.amount })
      .from(transactionSplits).where(eq(transactionSplits.transactionId, inherited))).toEqual(expect.arrayContaining([
      { merchantId: null, amount: "7.00" }, { merchantId: a, amount: "23.00" },
    ]));
    await purchase(owner, cash, last, a, "8.00", [{ merchantId: b, amount: "8.00" }]);
    await purchase(owner, cash, last, untouched, "4.00");
    await purchase(owner, cash, prior.from, a, "25.00", [{ amount: "5.00" }, { merchantId: b, amount: "20.00" }]);
    await purchase(owner, cash, prior.to, b, "12.00");
    await purchase(owner, cash, prior.to, untouched, "6.00");

    const compare = { compare: "previous_period" };
    const expected = [
      { id: a, current: "33.00", previous: "5.00", first: ["10.00", "5.00"], last: ["23.00", "0.00"] },
      { id: b, current: "55.00", previous: "32.00", first: ["40.00", "20.00"], last: ["15.00", "12.00"] },
      { id: untouched, current: "4.00", previous: "6.00", first: ["0.00", "0.00"], last: ["4.00", "6.00"] },
    ];
    for (const row of expected) {
      const report = await trend(owner, dates, row.id, compare);
      expect(report).toMatchObject({ range: { ...dates, interval: "day", baseCurrency: "ZMW" }, ...compare,
        totals: { current: money(row.current), previous: money(row.previous) } });
      expect(report.series).toEqual([point(first, row.first[0], row.first[1]), point(zero, "0.00", "0.00"),
        point(last, row.last[0], row.last[1])]);
      expect((await breakdown(owner, dates, row.id)).total).toEqual(report.totals.current);
      expect((await breakdown(owner, prior, row.id)).total).toEqual(report.totals.previous);
    }

    const unfiltered = await trend(owner, dates, undefined, compare);
    expect(unfiltered.series).toEqual([point(first, "50.00", "25.00"), point(zero, "0.00", "0.00"), point(last, "42.00", "18.00")]);
    expect(unfiltered.totals).toMatchObject({ current: money("92.00"), previous: money("43.00") });
    const cashflow = await get(owner, "cashflow", { ...dates, interval: "day" }).expect(200);
    expect(cashflow.body.data.totals.expenses).toEqual(money("92.00"));
    const parentCashflow = await get(owner, "cashflow", { ...dates, interval: "day", merchantId: a }).expect(200);
    expect(parentCashflow.body.data.totals.expenses).toEqual(money("58.00"));
  }, 30_000);

  it("prices selected booked splits on their own dates and refuses missing FX only when used", async () => {
    const date = "2026-02-20", prior = "2026-02-19", unpriced = "XTS";
    const usd = await insertAccount(owner, { currency: "USD", balance: "500.00", initialBalance: "500.00" });
    const unrated = await insertAccount(owner, { currency: unpriced });
    await expectMissingRateFixture(owner, unpriced, date);
    for (const [day, rate] of [[prior, "5.25"], [date, "2.50"]]) {
      await post(owner, "/api/investments/fx-rates", { fromCurrency: "USD", toCurrency: "ZMW", rate, date: day, validThrough: day })
        .expect(201);
    }
    await purchase(owner, usd, date, b, "10.00", [{ merchantId: a, amount: "3.00" }, { amount: "7.00" }], "USD");
    await purchase(owner, usd, prior, a, "10.00", [{ amount: "4.00" }, { merchantId: b, amount: "6.00" }], "USD");
    await legacy(owner, unrated, date, a, "5.00", { type: "income", currency: unpriced });
    const redirected = await legacy(owner, unrated, date, a, "4.00", { currency: unpriced });
    await db.insert(transactionSplits).values({ transactionId: redirected, merchantId: b, amount: "4.00" });

    const selected = await trend(owner, window(date), a, { compare: "previous_period" });
    expect(selected.series).toEqual([point(date, "7.50", "21.00")]);
    expect(selected.totals).toMatchObject({ current: money("7.50"), previous: money("21.00") });
    expect((await breakdown(owner, window(date), a)).total).toEqual(selected.totals.current);
    expect((await breakdown(owner, window(prior), a)).total).toEqual(selected.totals.previous);
    expect((await trend(owner, window(prior), b)).series).toEqual([point(prior, "31.50")]);

    const missing = await trendRequest(owner, window(date), b).expect(422);
    expect(missing.body).toMatchObject({ success: false, error: { code: "MISSING_FX_RATE", details: { from: unpriced, to: "ZMW", date } } });
    expect(missing.body.data).toBeUndefined();
    expect((await breakdownRequest(owner, window(date), b).expect(422)).body).toEqual(missing.body);
    const priorMissing = await trendRequest(owner, window("2026-02-21"), b, { compare: "previous_period" }).expect(422);
    expect(priorMissing.body).toEqual(missing.body);
  }, 30_000);

  it("rounds dated split values after combining them in each monthly prior-year bucket", async () => {
    const dates = window("2025-02-01", "2025-03-31");
    const usd = await insertAccount(owner, { currency: "USD" });
    const unpriced = "XTS", unpricedDay = "2024-03-15";
    const unrated = await insertAccount(owner, { currency: unpriced });
    await expectMissingRateFixture(owner, unpriced, unpricedDay);
    // Each selected allocation converts to exactly 0.005 ZMW on its own booked date.
    for (const [date, rate, amount, parent] of [
      ["2025-02-10", "0.50", "0.01", "2.01"], ["2025-02-12", "0.25", "0.02", "2.02"],
      ["2024-02-10", "0.50", "0.01", "2.01"], ["2024-02-29", "0.25", "0.02", "2.02"],
    ]) {
      await post(owner, "/api/investments/fx-rates", { fromCurrency: "USD", toCurrency: "ZMW", rate, date, validThrough: date }).expect(201);
      await purchase(owner, usd, date, b, parent, [{ merchantId: a, amount }, { amount: "2.00" }], "USD");
    }
    const redirected = await legacy(owner, unrated, unpricedDay, a, "4.00", { currency: unpriced });
    await db.insert(transactionSplits).values({ transactionId: redirected, merchantId: b, amount: "4.00" });

    const days = await trend(owner, window("2025-02-10", "2025-02-12"), a);
    expect(days.series).toEqual([point("2025-02-10", "0.01"), point("2025-02-11", "0.00"), point("2025-02-12", "0.01")]);
    const comparison = { interval: "month", compare: "previous_year" };
    const report = await trend(owner, dates, a, comparison);
    expect(report.series).toEqual([point("2025-02-01", "0.01", "0.01"), point("2025-03-01", "0.00", "0.00")]);
    expect(report).toMatchObject({ compare: "previous_year", totals: { current: money("0.01"), previous: money("0.01"), changePct: 0 } });
    expect((await breakdown(owner, dates, a)).total).toEqual(report.totals.current);
    expect((await breakdown(owner, window("2024-02-01", "2024-03-31"), a)).total).toEqual(report.totals.previous);
    const missing = await trendRequest(owner, dates, b, comparison).expect(422);
    expect(missing.body).toMatchObject({ success: false,
      error: { code: "MISSING_FX_RATE", details: { from: unpriced, to: "ZMW", date: unpricedDay } },
    });
  }, 30_000);

  it("refuses unknown units and reconciles every sibling on each contributing parent", async () => {
    const date = "2026-02-23";
    const unknown = await legacy(owner, cash, date, b, "3.00", { currency: null });
    await db.insert(transactionSplits).values({ transactionId: unknown, merchantId: a, amount: "3.00" });
    expectUnavailable(await trendRequest(owner, window(date), a));
    expectUnavailable(await breakdownRequest(owner, window(date), a));
    expect((await trend(owner, window(date), b)).series).toEqual([point(date, "0.00")]);

    const invalidDay = "2026-02-24";
    const redirected = await legacy(owner, cash, invalidDay, a, "5.00");
    await db.insert(transactionSplits).values({ transactionId: redirected, merchantId: b, amount: "4.00" });
    expect((await trend(owner, window(invalidDay), a)).series).toEqual([point(invalidDay, "0.00")]);
    expectUnavailable(await trendRequest(owner, window(invalidDay), b));

    const first = await legacy(owner, cash, invalidDay, b, "50.00");
    const second = await legacy(owner, cash, invalidDay, b, "20.00");
    // A report-wide reconciliation would let the missing 10 cancel the extra 10.
    await db.insert(transactionSplits).values([
      { transactionId: first, merchantId: a, amount: "10.00" }, { transactionId: first, merchantId: b, amount: "30.00" },
      { transactionId: second, merchantId: a, amount: "4.00" }, { transactionId: second, merchantId: b, amount: "26.00" },
    ]);
    expectUnavailable(await trendRequest(owner, window(invalidDay), a));
    expectUnavailable(await breakdownRequest(owner, window(invalidDay), a));
    for (const [id, amount] of [[first, "40.00"], [second, "16.00"]]) {
      await db.update(transactionSplits).set({ amount }).where(and(eq(transactionSplits.transactionId, id), eq(transactionSplits.merchantId, b)));
    }
    expect((await trend(owner, window(invalidDay), a)).series).toEqual([point(invalidDay, "14.00")]);
    expect((await breakdown(owner, window(invalidDay), a)).total).toEqual(money("14.00"));
  }, 30_000);

  it("respects signed owner scope, private and deleted accounts, and foreign merchant attribution", async () => {
    const date = "2026-02-25";
    const dates = window(date);
    const overseas = await createMerchant(peer, "Synthetic foreign merchant");
    await purchase(peer, await insertAccount(peer), date, overseas, "7.00");
    await purchase(owner, cash, date, a, "9.00");
    const shared = await insertAccount(owner, { ownerUserId: localMember });
    const privateAccount = await insertAccount(owner, { ownerUserId: localMember, isPrivate: true });
    const deletedAccount = await insertAccount(owner, { deletedAt: new Date() });
    await legacy(owner, shared, date, a, "2.00", { ownerUserId: localMember });
    await legacy(owner, privateAccount, date, a, "70.00", { ownerUserId: localMember, currency: null });
    await legacy(owner, deletedAccount, date, a, "85.00", { currency: null });
    await legacy(owner, shared, date, a, "90.00", { ownerUserId: localMember, isPrivate: true });
    const foreignSplit = await legacy(owner, cash, date, a, "23.00");
    await db.insert(transactionSplits).values({ transactionId: foreignSplit, merchantId: overseas, amount: "23.00" });

    expect((await trend(owner, dates, a)).series).toEqual([point(date, "11.00")]);
    expect((await trend(owner, dates, a, { scope: "mine" })).series).toEqual([point(date, "9.00")]);
    expect((await breakdown(owner, dates, a)).total).toEqual(money("11.00"));
    expect((await breakdown(owner, dates, a, { scope: "mine" })).total).toEqual(money("9.00"));
    expect((await trend(owner, dates, overseas)).series).toEqual([point(date, "0.00")]);
    expect(await breakdown(owner, dates, overseas)).toMatchObject({ total: money("0.00"), items: [] });
    expect((await trend(peer, dates, overseas)).series).toEqual([point(date, "7.00")]);
  }, 30_000);

  it("keeps a protected coupon out of merchant attribution while retaining ordinary spending", async () => {
    const date = "2026-02-28", dates = window(date);
    const custody = await insertAccount(owner, { isPrivate: true, type: "investment" });
    const bondId = randomUUID(), paymentId = randomUUID();
    await db.insert(grzBonds).values({ id: bondId, householdId: owner.householdId, accountId: custody,
      bondName: "Synthetic private custody", tenorYears: 5, faceValue: "1000.00", purchasePrice: "950.00",
      purchaseDate: "2025-01-01", maturityDate: "2030-01-01", couponRate: "0.20" });
    await db.insert(grzBondPayments).values({ id: paymentId, bondId, paymentDate: date, paymentType: "coupon",
      grossAmount: "100.00", withholdingTax: "15.00", netAmount: "85.00" });
    const paid = await post(owner, `/api/grz/payments/${paymentId}/pay`, { accountId: cash, date }).expect(200);
    const id = paid.body.data.incomeTransactionId as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Add only legacy descriptive attribution. The signed writer supplies the actual cash and receipt proof.
    await db.update(transactions).set({ merchantId: a }).where(and(eq(transactions.id, id), eq(transactions.householdId, owner.householdId)));
    await db.insert(transactionSplits).values({ transactionId: id, merchantId: a, amount: "85.00" });
    await purchase(owner, cash, date, a, "6.00");

    expect((await trend(owner, dates, a)).series).toEqual([point(date, "6.00")]);
    expect((await breakdown(owner, dates, a)).total).toEqual(money("6.00"));
    expect(await breakdown(owner, dates, a, { type: "income" })).toMatchObject({ total: money("0.00"), items: [] });
    expect(await breakdown(owner, dates, undefined, { type: "income" })).toMatchObject({
      total: money("85.00"), items: [{ entityId: "no-merchant", value: money("85.00") }],
    });
  }, 30_000);
});
