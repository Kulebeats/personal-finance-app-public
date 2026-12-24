/**
 * NEW-13 follow-up: a goal link and every economic edit of its source convert
 * at the trusted dated-flow rate (the household's eligible override, else an
 * in-date provider observation), never at the legacy fx_rates mirror. Unlink
 * refolds the stored effect and needs no rate. Reuses the signed R04 fixture
 * households, actors and cleanup; provider and legacy rows are removed by id.
 * Sources are created through the signed transaction route, so each carries
 * its posting receipt and CREATE audit and has moved its account balance.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import request from "supertest";
import {
  accounts, auditLogs, fxRates, goalActivityLog, goalContributions, goals, householdFxRateOverrides,
  providerFxQuotes, transactionGoalLinks, transactions,
} from "@shared/schema";
import { db } from "../../../db";
import { Money } from "../../../core/money";
import { providerFlowObservation } from "../../../testing/fixtures/provider-flow-observation";
import { a, actors, app, b, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const SOURCE_DATE = "2025-08-19";
const UNCOVERED_DATE = "2025-08-26";
const goalIds = [randomUUID(), randomUUID()];
const dollarAccount = randomUUID();
const quoteIds: string[] = [];
const legacyIds: string[] = [];
let dollarTx = "";

const member = () => actors.get("member")!.cookie;
const link = (goalId: string, transactionId = dollarTx) => request(app).post(`/api/goals/${goalId}/transactions`)
  .set("Cookie", member()).send({ transactionId, linkType: "contribution", confirmOverfund: true });
const edit = (body: object, transactionId = dollarTx) =>
  request(app).put(`/api/transactions/${transactionId}`).set("Cookie", member()).send(body);

async function clearGoals() {
  await db.delete(transactionGoalLinks).where(inArray(transactionGoalLinks.goalId, goalIds));
  await db.delete(goalContributions).where(inArray(goalContributions.goalId, goalIds));
  await db.delete(goalActivityLog).where(inArray(goalActivityLog.goalId, goalIds));
  await db.delete(goals).where(inArray(goals.id, goalIds));
}

async function clearRates() {
  if (quoteIds.length) await db.delete(providerFxQuotes).where(inArray(providerFxQuotes.id, quoteIds.splice(0)));
  if (legacyIds.length) await db.delete(fxRates).where(inArray(fxRates.id, legacyIds.splice(0)));
  await db.delete(householdFxRateOverrides).where(inArray(householdFxRateOverrides.householdId, [a, b]));
}

async function observe(rate: string, effectiveDate = SOURCE_DATE) {
  const id = randomUUID(); quoteIds.push(id);
  await db.insert(providerFxQuotes).values(providerFlowObservation({ id, fromCurrency: "USD", rate, effectiveDate }));
}

async function legacyMirror(rate: string, date: string) {
  const id = randomUUID(); legacyIds.push(id);
  await db.insert(fxRates).values({ id, fromCurrency: "USD", toCurrency: "ZMW", rate, date, source: "manual" });
}

async function override(householdId: string, rate: string) {
  await db.insert(householdFxRateOverrides).values({
    householdId, actorUserId: actors.get(householdId === a ? "owner" : "outsider")!.id,
    fromCurrency: "USD", toCurrency: "ZMW", effectiveDate: SOURCE_DATE, validThrough: SOURCE_DATE, rate,
  });
}

/** Creates a USD income through the signed route and checks its receipt, CREATE audit and balance move. */
async function createDollarIncome(amount: string): Promise<string> {
  const [{ balance: before }] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, dollarAccount));
  const created = await request(app).post("/api/transactions").set("Cookie", member()).send({
    accountId: dollarAccount, type: "income", amount: { amount, currency: "USD" }, date: SOURCE_DATE, name: `NEW13F income ${amount}`,
  }).expect(201);
  const id = (created.body.data as { id: string }).id;
  const [row] = await db.select().from(transactions).where(eq(transactions.id, id));
  expect(row).toMatchObject({ currency: "USD", amount, date: SOURCE_DATE, postingMode: "posted", postedAccountIsAsset: true });
  expect(new Money(row.postedBalanceDelta!).equals(new Money(amount))).toBe(true);
  const creates = await db.select().from(auditLogs)
    .where(and(eq(auditLogs.entityType, "transaction"), eq(auditLogs.entityId, id), eq(auditLogs.action, "CREATE")));
  expect(creates).toHaveLength(1);
  const [{ balance: after }] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, dollarAccount));
  expect(new Money(after).equals(new Money(before).add(new Money(amount)))).toBe(true);
  return id;
}

async function persistedState() {
  return {
    goals: await db.select().from(goals).where(inArray(goals.id, goalIds)).orderBy(goals.id),
    links: await db.select().from(transactionGoalLinks).where(inArray(transactionGoalLinks.goalId, goalIds)).orderBy(transactionGoalLinks.goalId),
    contributions: await db.select().from(goalContributions).where(inArray(goalContributions.goalId, goalIds)).orderBy(goalContributions.goalId),
    activity: await db.select().from(goalActivityLog).where(inArray(goalActivityLog.goalId, goalIds)).orderBy(goalActivityLog.id),
    audit: await db.select().from(auditLogs).where(inArray(auditLogs.entityId, [...goalIds, dollarTx])).orderBy(auditLogs.id),
    transactions: await db.select().from(transactions).where(eq(transactions.id, dollarTx)),
    accounts: await db.select().from(accounts).where(eq(accounts.id, dollarAccount)),
  };
}

async function progress(goalId: string) {
  const [goal] = await db.select({ currentAmount: goals.currentAmount }).from(goals).where(eq(goals.id, goalId));
  return goal.currentAmount;
}

describe("NEW-13 goal links convert at the trusted dated-flow rate", () => {
  beforeAll(start, 20_000);
  beforeEach(async () => {
    await clearGoals();
    await clearRates();
    await reset();
    // No other suite's observation may cover these dates, or the refusals would not test anything.
    const foreign = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
      eq(providerFxQuotes.fromCurrency, "USD"), eq(providerFxQuotes.toCurrency, "ZMW"),
      lte(providerFxQuotes.effectiveDate, UNCOVERED_DATE), gte(providerFxQuotes.validThrough, SOURCE_DATE),
    ));
    expect(foreign).toEqual([]);
    await db.insert(accounts).values({ id: dollarAccount, householdId: a, name: "NEW13F dollars", type: "checking",
      currency: "USD", initialBalance: "1000.00", balance: "1000.00", isPrivate: false, ownerUserId: actors.get("owner")!.id });
    dollarTx = await createDollarIncome("10.00");
    await db.insert(goals).values(goalIds.map((id, index) => ({
      id, householdId: a, name: `NEW13F goal ${index}`, type: "save_up" as const, goalType: "other",
      targetAmount: "1000.00", currentAmount: "5.00", currency: "ZMW",
    })));
  });
  afterEach(async () => { await clearGoals(); await clearRates(); });
  afterAll(async () => { await clearGoals(); await clearRates(); await stop(); });

  it("refuses a link that only the legacy mirror could price, writing nothing", async () => {
    await legacyMirror("9.00", SOURCE_DATE);
    const before = await persistedState();
    const refused = await link(goalIds[0]).expect(422);
    expect(refused.body).toMatchObject({ success: false,
      error: { code: "MISSING_FX_RATE", details: { from: "USD", to: "ZMW", date: SOURCE_DATE } } });
    expect(await persistedState()).toEqual(before);
  });

  it("books one link and one mirror at the in-date observation, ignoring a different legacy row", async () => {
    await legacyMirror("9.00", SOURCE_DATE);
    await observe("2.50");
    await link(goalIds[0]).expect(201);
    const after = await persistedState();
    expect(after.goals.find(goal => goal.id === goalIds[0])?.currentAmount).toBe("30.00");
    expect(after.links).toHaveLength(1);
    const [booked] = after.links;
    expect(booked).toMatchObject({ transactionId: dollarTx, amount: "25.00", sourceAmount: "10.00", sourceCurrency: "USD", appliedDelta: "25.00" });
    expect(booked.fxRate).toBe("2.500000000000");
    expect(after.contributions).toHaveLength(1);
    expect(after.contributions[0]).toMatchObject({ transactionId: dollarTx, amount: "25.00", date: SOURCE_DATE, appliedDelta: "25.00" });
    expect(after.audit.filter(row => row.action === "LINK")).toHaveLength(1);
  });

  it("prefers the household's own override and never another household's", async () => {
    await observe("2.50");
    await override(b, "4.00");
    await link(goalIds[0]).expect(201);
    expect(await progress(goalIds[0])).toBe("30.00");
    await override(a, "3.00");
    await link(goalIds[1]).expect(201);
    expect(await progress(goalIds[1])).toBe("35.00");
  });

  it("rolls back the source, its account and every linked goal when an edit moves to an uncovered date", async () => {
    await observe("2.50");
    await legacyMirror("9.00", UNCOVERED_DATE);
    for (const goalId of goalIds) await link(goalId).expect(201);
    const before = await persistedState();
    const refused = await edit({ amount: { amount: "12.00", currency: "USD" }, date: UNCOVERED_DATE }).expect(422);
    expect(refused.body).toMatchObject({ error: { code: "MISSING_FX_RATE", details: { from: "USD", to: "ZMW", date: UNCOVERED_DATE } } });
    expect(await persistedState()).toEqual(before);

    // Control: the same edit on the covered date posts the USD 2 delta and reprices both goals.
    await edit({ amount: { amount: "12.00", currency: "USD" } }).expect(200);
    const after = await persistedState();
    expect(new Money(after.accounts[0].balance!).equals(new Money(before.accounts[0].balance!).add(new Money("2.00")))).toBe(true);
    expect(new Money(after.transactions[0].postedBalanceDelta!).equals(new Money("12.00"))).toBe(true);
    expect(after.goals.map(goal => goal.currentAmount)).toEqual(["35.00", "35.00"]);
    expect(after.links.map(row => [row.goalId, row.amount, row.sourceAmount, row.fxRate, row.appliedDelta]))
      .toEqual(goalIds.slice().sort().map(goalId => [goalId, "30.00", "12.00", "2.500000000000", "30.00"]));
    expect(after.contributions.map(row => [row.goalId, row.amount, row.date, row.appliedDelta]))
      .toEqual(goalIds.slice().sort().map(goalId => [goalId, "30.00", SOURCE_DATE, "30.00"]));
  });

  it("reprices a booked contribution after a signed date-only edit without moving USD cash", async () => {
    const nextDay = "2025-08-20";
    await observe("2.50");
    await observe("3.00", nextDay);
    const [goalId] = goalIds;
    await link(goalId).expect(201);
    const before = await persistedState();
    const beforeDetail = await request(app).get(`/api/goals/${goalId}`).set("Cookie", member()).expect(200);
    expect(beforeDetail.body.data.currentAmount).toEqual({ amount: "30.00", currency: "ZMW" });
    expect(before.links).toMatchObject([{
      goalId, transactionId: dollarTx, amount: "25.00", sourceAmount: "10.00", sourceCurrency: "USD",
      fxRate: "2.500000000000", appliedDelta: "25.00",
    }]);
    expect(before.contributions).toMatchObject([{
      goalId, transactionId: dollarTx, amount: "25.00", date: SOURCE_DATE, appliedDelta: "25.00",
    }]);
    expect(before.accounts[0].balance).toBe("1010.00");

    const updated = await edit({ date: nextDay }).expect(200);
    expect(updated.body.data).toMatchObject({ id: dollarTx, date: nextDay, amount: { amount: "10.00", currency: "USD" } });

    const after = await persistedState();
    const afterDetail = await request(app).get(`/api/goals/${goalId}`).set("Cookie", member()).expect(200);
    expect(afterDetail.body.data.currentAmount).toEqual({ amount: "35.00", currency: "ZMW" });
    expect(after.goals.find((goal) => goal.id === goalId)?.currentAmount).toBe("35.00");
    expect(after.links).toMatchObject([{
      id: before.links[0].id, goalId, transactionId: dollarTx, amount: "30.00", sourceAmount: "10.00",
      sourceCurrency: "USD", fxRate: "3.000000000000", appliedDelta: "30.00",
    }]);
    expect(after.contributions).toMatchObject([{
      id: before.contributions[0].id, goalId, transactionId: dollarTx, amount: "30.00", date: nextDay, appliedDelta: "30.00",
    }]);
    expect(after.accounts[0].balance).toBe(before.accounts[0].balance);
    expect(after.transactions[0]).toMatchObject({
      date: nextDay, currency: "USD", amount: "10.00", postedBalanceDelta: before.transactions[0].postedBalanceDelta,
    });
  });

  it("converts at the exact 12-place provider rate, rounds only the booked amount, and stores that rate", async () => {
    const NEXT_DAY = "2025-08-20";
    await observe("2.124999999999");
    await observe("2.124999999999", NEXT_DAY);
    const dollar = await createDollarIncome("1.00");
    await link(goalIds[0], dollar).expect(201);
    const linked = async () => (await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.transactionId, dollar)))[0];
    const mirror = async () => (await db.select().from(goalContributions).where(eq(goalContributions.transactionId, dollar)))[0];
    // 1.00 × 2.124999999999 = 2.124999999999 → 2.12 (rounding the rate first would have booked 2.13).
    expect(await linked()).toMatchObject({ amount: "2.12", sourceAmount: "1.00", fxRate: "2.124999999999", appliedDelta: "2.12" });
    const [linkAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, goalIds[0]), eq(auditLogs.action, "LINK")));
    expect(linkAudit.details).toMatchObject({ amount: "2.12", sourceAmount: "1.00", sourceCurrency: "USD", fxRate: "2.124999999999" });
    expect(await progress(goalIds[0])).toBe("7.12");

    // A date edit reapplies the link at the new date's observation and keeps the exact rate.
    await edit({ date: NEXT_DAY }, dollar).expect(200);
    expect(await linked()).toMatchObject({ amount: "2.12", fxRate: "2.124999999999", appliedDelta: "2.12" });
    expect(await mirror()).toMatchObject({ amount: "2.12", date: NEXT_DAY, appliedDelta: "2.12" });

    // 3.00 × 2.124999999999 = 6.374999999997 → 6.37 (a rounded rate would have booked 6.38).
    await edit({ amount: { amount: "3.00", currency: "USD" } }, dollar).expect(200);
    expect(await linked()).toMatchObject({ amount: "6.37", sourceAmount: "3.00", fxRate: "2.124999999999", appliedDelta: "6.37" });
    expect(await mirror()).toMatchObject({ amount: "6.37", appliedDelta: "6.37" });
    expect(await progress(goalIds[0])).toBe("11.37");
  });

  it("books a large amount at the exact product, past Decimal's 20 significant digits, on create and edit", async () => {
    const NEXT_DAY = "2025-08-20";
    await observe("24.500099999999");
    await observe("24.500099999999", NEXT_DAY);
    const large = await createDollarIncome("1000000.01");
    await link(goalIds[0], large).expect(201);
    const linked = async () => (await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.transactionId, large)))[0];
    const mirror = async () => (await db.select().from(goalContributions).where(eq(goalContributions.transactionId, large)))[0];
    // 1000000.01 × 24.500099999999 = 24500100.24499999999999 → 24500100.24; a 20-digit
    // intermediate rounds it to 24500100.245 first and books 24500100.25.
    expect(await linked()).toMatchObject({ amount: "24500100.24", sourceAmount: "1000000.01", fxRate: "24.500099999999", appliedDelta: "24500100.24" });
    expect(await mirror()).toMatchObject({ amount: "24500100.24", date: SOURCE_DATE, appliedDelta: "24500100.24" });
    const [linkAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, goalIds[0]), eq(auditLogs.action, "LINK")));
    expect(linkAudit.details).toMatchObject({ amount: "24500100.24", sourceAmount: "1000000.01", sourceCurrency: "USD", fxRate: "24.500099999999" });
    expect(await progress(goalIds[0])).toBe("24500105.24");

    // A date edit reapplies at the next day's observation with the same exact product.
    await edit({ date: NEXT_DAY }, large).expect(200);
    expect(await linked()).toMatchObject({ amount: "24500100.24", fxRate: "24.500099999999", appliedDelta: "24500100.24" });
    expect(await mirror()).toMatchObject({ amount: "24500100.24", date: NEXT_DAY, appliedDelta: "24500100.24" });
    expect(await progress(goalIds[0])).toBe("24500105.24");

    // An amount edit reverses exactly the booked 24500100.24 and books 1.00 × 24.500099999999 → 24.50.
    await edit({ amount: { amount: "1.00", currency: "USD" } }, large).expect(200);
    expect(await linked()).toMatchObject({ amount: "24.50", sourceAmount: "1.00", fxRate: "24.500099999999", appliedDelta: "24.50" });
    expect(await mirror()).toMatchObject({ amount: "24.50", appliedDelta: "24.50" });
    expect(await progress(goalIds[0])).toBe("29.50");
  });

  it("stores and reads back an 11-integer-digit household override exactly", async () => {
    await override(a, "12345678901.12345678");
    const cent = await createDollarIncome("0.01");
    await link(goalIds[0], cent).expect(201);
    const [booked] = await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.transactionId, cent));
    // 0.01 × 12345678901.12345678 = 123456789.0112345678 → 123456789.01.
    expect(booked).toMatchObject({ amount: "123456789.01", sourceAmount: "0.01", fxRate: "12345678901.123456780000", appliedDelta: "123456789.01" });
    const [mirror] = await db.select().from(goalContributions).where(eq(goalContributions.transactionId, cent));
    expect(mirror).toMatchObject({ amount: "123456789.01", appliedDelta: "123456789.01" });
    const [linkAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, goalIds[0]), eq(auditLogs.action, "LINK")));
    expect(linkAudit.details).toMatchObject({ amount: "123456789.01", fxRate: "12345678901.123456780000" });
    expect(await progress(goalIds[0])).toBe("123456794.01");
  });

  it("refuses a conversion the goal columns cannot hold, writing nothing, on link and on source edit", async () => {
    // 100000.00 × 99000000000 = 9.9e15 > numeric(15,2): a typed refusal, not PostgreSQL 22003 (a 500).
    await override(a, "99000000000");
    const big = await createDollarIncome("100000.00");
    const before = await persistedState();
    const refused = await link(goalIds[0], big).expect(400);
    expect(refused.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR", fields: [{ field: "amount" }] } });
    expect(await persistedState()).toEqual(before);
    expect(await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.transactionId, big))).toEqual([]);

    // 10.00 × 99000000000 = 990000000000.00 fits; editing the source to USD 100000 does not,
    // and the source, its account and the goal must all roll back.
    await link(goalIds[0]).expect(201);
    const linked = await persistedState();
    expect(linked.links.map(row => [row.amount, row.fxRate])).toEqual([["990000000000.00", "99000000000.000000000000"]]);
    const editRefused = await edit({ amount: { amount: "100000.00", currency: "USD" } }).expect(400);
    expect(editRefused.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR", fields: [{ field: "amount" }] } });
    expect(await persistedState()).toEqual(linked);
  });

  it("refuses a link whose converted amount fits but would carry the goal total past numeric(15,2), writing nothing", async () => {
    // 60.00 × 99000000000 = 5940000000000.00 fits the column on its own; the
    // goal's total after a second one (11880000000005.00) does not, so only the
    // progress write's guard can refuse it.
    await override(a, "99000000000");
    const first = await createDollarIncome("60.00");
    const second = await createDollarIncome("60.00");
    await link(goalIds[0], first).expect(201);
    expect(await progress(goalIds[0])).toBe("5940000000005.00");
    const before = await persistedState();
    const refused = await link(goalIds[0], second).expect(400);
    expect(refused.body).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR", fields: [{ field: "amount" }] } });
    expect(await persistedState()).toEqual(before);
    expect(await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.transactionId, second))).toEqual([]);
  });

  it("unlinks the originally booked contribution when no rate is available any more", async () => {
    await observe("2.50");
    await link(goalIds[0]).expect(201);
    await clearRates();
    const before = await persistedState();
    await request(app).delete(`/api/goals/${goalIds[0]}/transactions/${dollarTx}`).set("Cookie", member()).expect(200);
    const after = await persistedState();
    expect(after.goals.find(goal => goal.id === goalIds[0])?.currentAmount).toBe("5.00");
    expect(after.links).toEqual([]);
    expect(after.contributions).toEqual([]);
    expect(after.transactions).toEqual(before.transactions);
    expect(after.accounts).toEqual(before.accounts);
    expect(after.activity).toHaveLength(before.activity.length + 1);
    expect(after.audit).toHaveLength(before.audit.length + 1);
  });
});
