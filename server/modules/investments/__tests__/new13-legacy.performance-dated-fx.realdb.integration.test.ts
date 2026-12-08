// NEW-13 (legacy callers): investment performance converts each cash flow at
// the trusted dated rate for the flow's own date: the household's override
// valid on it first, else a provider observation valid on it. The legacy
// carry-forward mirror (fx_rates) is never used, so a flow no trusted source
// covers makes the series unavailable (422), never a number.
// Real HTTP against real Postgres over both performance routes; no mocks.
//
// Synthetic matrix (USD household, ZMW brokerage, ZMW deposits):
//   D2 K200, provider A 0.05 (D2 only)            -> USD 10
//   D3 K500, provider B 0.04 (D3..D4)             -> USD 20
//   D4 K600, override 0.05 beats provider B 0.04  -> USD 30 (provider: 24)
//   legacy fx_rates 0.5 from D1 would price every flow; it must not.
// Snapshots 100, 110, 130, 160 USD: each period is a zero return only at
// those exact amounts.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { db, pool } from "../../../db";
import type { PerformanceDataPoint as PerformancePoint } from "@shared/investment-performance";
import {
  accountBalanceSnapshots, accounts, auditLogs, fxRates, householdFxRateOverrides, householdMembers, households,
  investmentTransactions, providerFxQuotes, users,
} from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { providerFlowObservation } from "../../../testing/fixtures/provider-flow-observation";

const password = "SyntheticNew13Perf123!";
const [D1, D2, D3, D4, D5] = ["2019-06-03", "2019-06-04", "2019-06-05", "2019-06-06", "2019-06-10"];
const [D_MID, D_AFTER] = ["2019-06-07", "2019-06-12"];
const ROUTES = ["/api/investments/performance", "/api/investments/analytics/performance"] as const;
const quoteIds = [randomUUID(), randomUUID()];
const legacyId = randomUUID();
const householdIds: string[] = [];
const userIds: string[] = [];
let app: Awaited<ReturnType<typeof getTestApp>>;

type Seed = { snapshots: Array<[string, string]>; deposits: Array<[string, string]>; overrideOn?: string };

async function seedHousehold({ snapshots, deposits, overrideOn }: Seed) {
  const householdId = randomUUID(), userId = randomUUID(), accountId = randomUUID();
  householdIds.push(householdId);
  userIds.push(userId);
  await db.insert(households).values({ id: householdId, name: "Synthetic NEW-13 performance", currency: "USD" });
  const email = `new13-perf-${userId}@example.invalid`;
  await db.insert(users).values({ id: userId, email, username: `new13-perf-${userId}`, passwordHash: await hashPassword(password), emailVerified: true });
  await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
  await db.insert(accounts).values({ id: accountId, householdId, name: "NEW13 brokerage", type: "investment", currency: "ZMW",
    initialBalance: "0", balance: "0", isPrivate: false, ownerUserId: userId });
  await db.insert(accountBalanceSnapshots).values(snapshots.map(([date, balance]) => ({ accountId, date, balance })));
  await db.insert(investmentTransactions).values(deposits.map(([transactionDate, amount]) => ({
    householdId, accountId, type: "transfer_in" as const, transactionDate, amount, currency: "ZMW", amountZmw: amount,
  })));
  if (overrideOn) {
    await db.insert(householdFxRateOverrides).values({ householdId, actorUserId: userId, fromCurrency: "ZMW", toCurrency: "USD",
      effectiveDate: overrideOn, validThrough: overrideOn, rate: "0.05" });
  }
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  return (login.headers["set-cookie"] as unknown as string[]).join("; ");
}

beforeAll(async () => {
  app = await getTestApp();
  const foreign = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
    eq(providerFxQuotes.fromCurrency, "ZMW"), eq(providerFxQuotes.toCurrency, "USD"),
    lte(providerFxQuotes.effectiveDate, D_AFTER), gte(providerFxQuotes.validThrough, D1),
  ));
  expect(foreign).toEqual([]);
  await db.insert(providerFxQuotes).values([
    providerFlowObservation({ id: quoteIds[0], fromCurrency: "ZMW", toCurrency: "USD", rate: "0.05", effectiveDate: D2 }),
    providerFlowObservation({ id: quoteIds[1], fromCurrency: "ZMW", toCurrency: "USD", rate: "0.04", effectiveDate: D3, validThrough: D4 }),
  ]);
  await db.insert(fxRates).values({ id: legacyId, fromCurrency: "ZMW", toCurrency: "USD", rate: "0.5", date: D1, source: "manual" });
}, 30_000);

afterAll(async () => {
  if (householdIds.length) {
    await db.delete(auditLogs).where(inArray(auditLogs.householdId, householdIds));
    await db.delete(investmentTransactions).where(inArray(investmentTransactions.householdId, householdIds));
    const ids = (await db.select({ id: accounts.id }).from(accounts).where(inArray(accounts.householdId, householdIds))).map(row => row.id);
    if (ids.length) await db.delete(accountBalanceSnapshots).where(inArray(accountBalanceSnapshots.accountId, ids));
    await db.delete(accounts).where(inArray(accounts.householdId, householdIds));
    await db.delete(householdFxRateOverrides).where(inArray(householdFxRateOverrides.householdId, householdIds));
    await db.delete(householdMembers).where(inArray(householdMembers.householdId, householdIds));
    await db.delete(households).where(inArray(households.id, householdIds));
  }
  for (const id of userIds) {
    await db.delete(auditLogs).where(eq(auditLogs.userId, id));
    await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [id]);
    await db.delete(users).where(eq(users.id, id));
  }
  await db.delete(providerFxQuotes).where(inArray(providerFxQuotes.id, quoteIds));
  await db.delete(fxRates).where(eq(fxRates.id, legacyId));
});

describe("NEW-13: investment performance converts each flow at its trusted dated rate", () => {
  it.each(ROUTES)("prices each deposit at its own date's provider observation, the override first, on %s", async route => {
    const cookie = await seedHousehold({
      snapshots: [[D1, "100.00"], [D2, "110.00"], [D3, "130.00"], [D4, "160.00"]],
      deposits: [[D2, "200.00"], [D3, "500.00"], [D4, "600.00"]],
      overrideOn: D4,
    });
    const response = await request(app).get(route).query({ timeframe: "ALL" }).set("Cookie", cookie).expect(200);
    const series: PerformancePoint[] = Array.isArray(response.body) ? response.body : response.body.data;
    expect(series.map(point => [point.date, point.value.amount, point.value.currency, point.twrIndex, point.twrReturnPercent])).toEqual([
      [D1, "100.00", "USD", 100, 0],
      [D2, "110.00", "USD", 100, 0],
      [D3, "130.00", "USD", 100, 0],
      [D4, "160.00", "USD", 100, 0],
    ]);
  });

  // D_MID is inside the D4..D5 period and no trusted source covers it; D5 is
  // the last snapshot date, still inside the window the series counts.
  const REFUSALS = ROUTES.flatMap(route => [D_MID, D5].map(date => [route, date] as const));
  it.each(REFUSALS)("refuses an in-window deposit no trusted source covers, ignoring the legacy mirror, on %s at %s", async (route, date) => {
    const cookie = await seedHousehold({ snapshots: [[D4, "100.00"], [D5, "110.00"]], deposits: [[date, "200.00"]] });
    const response = await request(app).get(route).query({ timeframe: "ALL" }).set("Cookie", cookie).expect(422);
    expect(response.body.error).toMatchObject({ code: "MISSING_FX_RATE", details: { from: "ZMW", to: "USD", date } });
    expect(JSON.stringify(response.body)).not.toContain("twrIndex");
  });

  // The series never counts a flow on the first snapshot date or after the
  // last one, so neither may need a rate. D1 and D_AFTER have no trusted
  // source (only the legacy mirror covers D1); the D2 deposit is priced.
  it.each(ROUTES)("ignores opening-day and after-final deposits without a trusted rate on %s", async route => {
    const cookie = await seedHousehold({
      snapshots: [[D1, "100.00"], [D2, "110.00"]],
      deposits: [[D1, "999.00"], [D2, "200.00"], [D_AFTER, "777.00"]],
    });
    const response = await request(app).get(route).query({ timeframe: "ALL" }).set("Cookie", cookie).expect(200);
    const series: PerformancePoint[] = Array.isArray(response.body) ? response.body : response.body.data;
    expect(series.map(point => [point.date, point.value.amount, point.value.currency, point.twrIndex, point.twrReturnPercent])).toEqual([
      [D1, "100.00", "USD", 100, 0],
      [D2, "110.00", "USD", 100, 0],
    ]);
  });

  it.each(ROUTES)("returns a one-date series without pricing a same-day deposit on %s", async route => {
    const cookie = await seedHousehold({ snapshots: [[D1, "100.00"]], deposits: [[D1, "999.00"], [D_AFTER, "777.00"]] });
    const response = await request(app).get(route).query({ timeframe: "ALL" }).set("Cookie", cookie).expect(200);
    const series: PerformancePoint[] = Array.isArray(response.body) ? response.body : response.body.data;
    expect(series.map(point => [point.date, point.value.amount, point.value.currency, point.twrIndex, point.twrReturnPercent]))
      .toEqual([[D1, "100.00", "USD", 100, 0]]);
  });
});
