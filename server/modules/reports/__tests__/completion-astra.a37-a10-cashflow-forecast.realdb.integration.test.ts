/**
 * A-37 and A-10 (Astra full-depth pass): the cash-flow forecast, over real
 * HTTP against real Postgres.
 *
 * - A-37: a recurring rule counts only from the month of its next due date. A
 *   rule first due in month three adds nothing to months one and two. The
 *   inclusive end-month behaviour (R14) is unchanged.
 * - A-10: a rule's amount is in its proven unit, not in whatever the
 *   household currency is now. After the household switches from ZMW to USD,
 *   a ZMW 100.00 rule is converted once at the household's dated rate, and
 *   the export carries the same unit. With no rate the forecast fails closed
 *   (422 MISSING_FX_RATE), never USD 100.00.
 * - NEW-13: the rate is the trusted one valid today (UTC, the report date): its
 *   own override first, else the latest provider observation valid today.
 *   The legacy carry-forward mirror (fx_rates) is never read, so an expired
 *   observation alone fails closed.
 *
 * Synthetic data only. The fixture household has no time zone, so its
 * calendar is UTC.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { parse } from "csv-parse/sync";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dataExports, fxRates, householdFxRateOverrides, households, providerFxQuotes, recurringTransactions,
} from "@shared/schema";
import { db } from "../../../db";
import { providerFlowObservation } from "../../../testing/fixtures/provider-flow-observation";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

type Actor = "owner" | "member";
type ForecastPoint = { periodStart: string; isForecast?: boolean; expenses: { amount: string; currency: string } };

const DAY_MS = 86_400_000;
const utcDay = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
/** A calendar day offset from one captured day, so every seed shares one clock reading. */
const shiftDay = (day: string, offset: number) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
const nextMonthStart = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1 + offset, 1)).toISOString().slice(0, 10);
};
const withDay = (monthStart: string, day: number) => `${monthStart.slice(0, 8)}${String(day).padStart(2, "0")}`;
const range = { from: utcDay(-30), to: utcDay(0) };

function signed(method: "get" | "post" | "put", path: string, who: Actor = "member") {
  const actor = actors.get(who)!;
  return request(app)[method](path).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

async function createRule(body: { name: string; amount: string; nextDueDate: string; endDate?: string }) {
  const response = await signed("post", "/api/recurring").send({
    accountId: ids.sharedAccount, type: "expense", frequency: "monthly", ...body,
    amount: { amount: body.amount, currency: "ZMW" },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.id as string;
}

const forecastResponse = (months: number) => signed("get", "/api/reports/cashflow").query({
  ...range, interval: "month", includeForecast: "true", forecastMonths: String(months),
});

/** Forecast expenses per forecast month: "amount currency". */
async function forecastExpenses(months: number): Promise<Record<string, string>> {
  const response = await forecastResponse(months);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const points = response.body.data.series as ForecastPoint[];
  return Object.fromEntries(points.filter(point => point.isForecast)
    .map(point => [point.periodStart, `${point.expenses.amount} ${point.expenses.currency}`]));
}

const exportCashflow = (months: number, who: Actor) => signed("post", "/api/reports/exports", who).send({
  reportType: "cashflow", format: "csv", startDate: range.from, endDate: range.to, scope: "household",
  interval: "month", includeForecast: true, forecastMonths: months,
});

async function exportedRows(months: number): Promise<Array<Record<string, string>>> {
  const created = await exportCashflow(months, "owner");
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const download = await signed("get", `/api/reports/exports/${created.body.data.id}?download=true`, "owner").expect(200);
  return parse(download.text, { columns: true, skip_empty_lines: true, record_delimiter: "\n" }) as Array<Record<string, string>>;
}

/** Forecast rows of the cash-flow CSV export: "expenses currency" per period. */
async function exportedForecastExpenses(months: number): Promise<Record<string, string>> {
  return Object.fromEntries((await exportedRows(months)).filter(row => row.dataType === "forecast")
    .map(row => [row.periodStart, `${row.expenses} ${row.currency}`]));
}

const seededQuoteIds: string[] = [];
const seededLegacyIds: string[] = [];

/** A ZMW to USD provider observation, registered for cleanup before it is written. */
async function seedProviderQuote(rate: string, effectiveDate: string, validThrough: string) {
  const id = randomUUID();
  seededQuoteIds.push(id);
  await db.insert(providerFxQuotes).values(providerFlowObservation({
    id, fromCurrency: "ZMW", toCurrency: "USD", rate, effectiveDate, validThrough,
  }));
}

/** A legacy mirror row a carry-forward would pick up; the forecast must ignore it. */
async function seedLegacyMirror(date: string) {
  const id = randomUUID();
  seededLegacyIds.push(id);
  await db.insert(fxRates).values({ id, fromCurrency: "ZMW", toCurrency: "USD", rate: "0.5", date, source: "manual" });
}

async function expectNoForeignQuotes() {
  const foreign = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
    eq(providerFxQuotes.fromCurrency, "ZMW"), eq(providerFxQuotes.toCurrency, "USD"),
    lte(providerFxQuotes.effectiveDate, utcDay(2)), gte(providerFxQuotes.validThrough, utcDay(-7)),
  ));
  expect(foreign).toEqual([]);
}

async function switchHouseholdTo(currency: string) {
  const response = await signed("put", "/api/household/general", "owner").send({ currency });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

describe("A-37 / A-10: the cash-flow forecast counts a rule from its first due month, in its own unit", () => {
  beforeAll(start, 20_000);
  beforeEach(resetAccountsAndMembership);
  afterEach(async () => {
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
    await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.householdId, a));
    if (seededQuoteIds.length) await db.delete(providerFxQuotes).where(inArray(providerFxQuotes.id, seededQuoteIds.splice(0)));
    if (seededLegacyIds.length) await db.delete(fxRates).where(inArray(fxRates.id, seededLegacyIds.splice(0)));
    await db.delete(dataExports).where(eq(dataExports.householdId, a));
    await db.update(households).set({ currency: "ZMW" }).where(eq(households.id, a));
  });
  afterAll(stop);

  it("A-37: a rule first due in month three adds nothing to months one and two; the end month is unchanged", async () => {
    const [m1, m2, m3, m4] = [0, 1, 2, 3].map(nextMonthStart);
    await createRule({ name: "A-37 starts in month three", amount: "30.00", nextDueDate: withDay(m3, 10) });
    // R14 control: due in month one, ends in month two, so months one and two count it and three and four do not.
    await createRule({ name: "A-37 ends in month two", amount: "7.00", nextDueDate: withDay(m1, 5), endDate: withDay(m2, 20) });

    expect(await forecastExpenses(4)).toEqual({
      [m1]: "7.00 ZMW", [m2]: "7.00 ZMW", [m3]: "30.00 ZMW", [m4]: "30.00 ZMW",
    });
  });

  it("refuses an ordinary member's household forecast export without creating an export", async () => {
    const response = await exportCashflow(2, "member");
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.error).toMatchObject({ code: "FORBIDDEN" });
    const exports = await db.select({ id: dataExports.id }).from(dataExports).where(eq(dataExports.householdId, a));
    expect(exports).toEqual([]);
  });

  it("A-10: after a switch to USD, a ZMW rule is converted once at the dated rate, on screen and in the export", async () => {
    const [m1, m2] = [0, 1].map(nextMonthStart);
    await createRule({ name: "A-10 ZMW rent", amount: "100.00", nextDueDate: withDay(m1, 3) });
    // Positive control: in the rule's own unit nothing converts.
    expect(await forecastExpenses(2)).toEqual({ [m1]: "100.00 ZMW", [m2]: "100.00 ZMW" });

    await switchHouseholdTo("USD");
    await db.insert(householdFxRateOverrides).values({
      householdId: a, actorUserId: actors.get("owner")!.id, fromCurrency: "ZMW", toCurrency: "USD",
      effectiveDate: utcDay(-1), validThrough: utcDay(60), rate: "0.05",
    });

    const expected = { [m1]: "5.00 USD", [m2]: "5.00 USD" };
    expect(await forecastExpenses(2)).toEqual(expected);
    expect(await exportedForecastExpenses(2)).toEqual(expected);
  });

  it("FIN-05: leaves a rule with no confirmed currency out and says so, on screen and in the export", async () => {
    const [m1, m2, m3] = [0, 1, 2].map(nextMonthStart);
    const leftOut = async (who: Actor = "member") => {
      const response = await signed("get", "/api/reports/cashflow", who).query({
        ...range, interval: "month", includeForecast: "true", forecastMonths: "2",
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.data.metadata.forecastConfig.unconfirmedRecurringCount;
    };
    await createRule({ name: "FIN-05 confirmed rent", amount: "100.00", nextDueDate: withDay(m1, 3) });
    expect(await leftOut()).toBeUndefined();
    expect((await exportedRows(2))[0]).not.toHaveProperty("recurringItemsLeftOut");

    // Written straight to storage, these have no record of the currency they were entered in.
    const unconfirmed = (name: string, nextDueDate: string, extra = {}) => ({
      name, nextDueDate, startDate: nextDueDate, householdId: a, accountId: ids.sharedAccount, amount: "900.00",
      type: "expense" as const, frequency: "monthly" as const, ...extra,
    });
    await db.insert(recurringTransactions).values([
      unconfirmed("FIN-05 unconfirmed", withDay(m1, 4)),
      unconfirmed("FIN-05 unconfirmed private", withDay(m1, 4), { accountId: ids.privateAccount }),
      unconfirmed("FIN-05 unconfirmed later", withDay(m3, 4)),
      unconfirmed("FIN-05 unconfirmed paused", withDay(m1, 4), { isPaused: true }),
    ]);

    expect(await forecastExpenses(2)).toEqual({ [m1]: "100.00 ZMW", [m2]: "100.00 ZMW" });
    expect(await leftOut()).toBe(1); // Another member's private rule is neither counted nor mentioned.
    expect(await leftOut("owner")).toBe(2);
    const rows = await exportedRows(2);
    expect(rows.filter(row => row.dataType === "forecast").map(row => row.recurringItemsLeftOut)).toEqual(["2", "2"]);
    expect(rows.filter(row => row.dataType === "actual").every(row => row.recurringItemsLeftOut === "")).toBe(true);

    // It needs no rate either: only the confirmed rule is converted after a currency change.
    await switchHouseholdTo("USD");
    await db.insert(householdFxRateOverrides).values({
      householdId: a, actorUserId: actors.get("owner")!.id, fromCurrency: "ZMW", toCurrency: "USD",
      effectiveDate: utcDay(-1), validThrough: utcDay(60), rate: "0.05",
    });
    expect(await forecastExpenses(2)).toEqual({ [m1]: "5.00 USD", [m2]: "5.00 USD" });
  });

  it("A-10: with no ZMW to USD rate the forecast fails closed and never shows USD 100.00", async () => {
    await createRule({ name: "A-10 ZMW rent unrated", amount: "100.00", nextDueDate: withDay(nextMonthStart(0), 3) });
    await switchHouseholdTo("USD");

    for (const response of [await forecastResponse(2), await exportCashflow(2, "owner")]) {
      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.error).toMatchObject({ code: "MISSING_FX_RATE", details: { from: "ZMW", to: "USD" } });
      expect(JSON.stringify(response.body)).not.toContain("100.00");
    }
  });

  it("NEW-13: converts at the latest provider observation valid today, never the legacy mirror; an override wins", async () => {
    await expectNoForeignQuotes();
    const [m1, m2] = [0, 1].map(nextMonthStart);
    await createRule({ name: "NEW-13 ZMW rent", amount: "100.00", nextDueDate: withDay(m1, 3) });
    await switchHouseholdTo("USD");
    // Two observations on different dates, both valid today: the later one prices it.
    // All seeds derive from one captured day, and both observations stay valid
    // through the next day (within the three-day observation limit), so a UTC
    // midnight before the request (the server reads its own today) cannot change
    // which one wins.
    const today = utcDay(0);
    await seedProviderQuote("0.04", shiftDay(today, -2), shiftDay(today, 1));
    await seedProviderQuote("0.03", shiftDay(today, -1), shiftDay(today, 1));
    await seedLegacyMirror(today);

    const provider = { [m1]: "3.00 USD", [m2]: "3.00 USD" };
    expect(await forecastExpenses(2)).toEqual(provider);
    expect(await exportedForecastExpenses(2)).toEqual(provider);

    await db.insert(householdFxRateOverrides).values({
      householdId: a, actorUserId: actors.get("owner")!.id, fromCurrency: "ZMW", toCurrency: "USD",
      effectiveDate: shiftDay(today, -1), validThrough: shiftDay(today, 60), rate: "0.05",
    });
    expect(await forecastExpenses(2)).toEqual({ [m1]: "5.00 USD", [m2]: "5.00 USD" });
  });

  it("NEW-13: an expired provider observation and the legacy mirror alone fail closed on today's date", async () => {
    await expectNoForeignQuotes();
    await createRule({ name: "NEW-13 ZMW rent stale", amount: "100.00", nextDueDate: withDay(nextMonthStart(0), 3) });
    await switchHouseholdTo("USD");
    const today = utcDay(0);
    await seedProviderQuote("0.04", shiftDay(today, -6), shiftDay(today, -3));
    await seedLegacyMirror(shiftDay(today, -1));

    const response = await forecastResponse(2);
    const afterRequest = utcDay(0);
    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toMatchObject({ code: "MISSING_FX_RATE", details: { from: "ZMW", to: "USD" } });
    // The server's report date is its own today: the captured day, or the next
    // one if a UTC midnight passed during the request.
    expect([today, afterRequest]).toContain(response.body.error.details.date);
    expect(JSON.stringify(response.body)).not.toContain("50.00");
  });
  // NEW-15: the rate date is today on the household's own calendar. At 23:00 UTC
  // on 10 March 2026 it is already 11 March in Lusaka; each case seeds exactly
  // one observation valid on one of those two dates.
  const PINNED_INSTANT = new Date("2026-03-10T23:00:00Z");
  const [UTC_DATE, LUSAKA_DATE] = ["2026-03-10", "2026-03-11"];
  /** Asserts no foreign quote overlaps the pinned dates, then seeds, then checks at the pinned instant in Lusaka. */
  async function inLusakaAtPinnedInstant(seed: () => Promise<void>, check: () => Promise<void>) {
    const foreign = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
      eq(providerFxQuotes.fromCurrency, "ZMW"), eq(providerFxQuotes.toCurrency, "USD"),
      lte(providerFxQuotes.effectiveDate, "2026-03-14"), gte(providerFxQuotes.validThrough, "2026-03-07"),
    ));
    expect(foreign).toEqual([]);
    await seed();
    const [{ timeZone }] = await db.select({ timeZone: households.timeZone }).from(households).where(eq(households.id, a));
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(PINNED_INSTANT);
    try {
      await check();
    } finally {
      clock.mockRestore();
      await db.update(households).set({ timeZone }).where(eq(households.id, a));
    }
  }

  it("NEW-15: converts at the rate valid on the household's calendar date, not the UTC date", async () => {
    await createRule({ name: "NEW-15 ZMW rent", amount: "100.00", nextDueDate: withDay(nextMonthStart(0), 3) });
    await switchHouseholdTo("USD");
    await inLusakaAtPinnedInstant(() => seedProviderQuote("0.04", LUSAKA_DATE, LUSAKA_DATE), async () => {
      const [m1, m2] = [0, 1].map(nextMonthStart);
      expect(await forecastExpenses(2)).toEqual({ [m1]: "4.00 USD", [m2]: "4.00 USD" });
    });
  });

  it("NEW-15: a rate valid only on the UTC date fails closed on the household's calendar date", async () => {
    await createRule({ name: "NEW-15 ZMW rent utc", amount: "100.00", nextDueDate: withDay(nextMonthStart(0), 3) });
    await switchHouseholdTo("USD");
    await inLusakaAtPinnedInstant(() => seedProviderQuote("0.04", UTC_DATE, UTC_DATE), async () => {
      const response = await forecastResponse(2);
      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.error).toMatchObject({ code: "MISSING_FX_RATE", details: { from: "ZMW", to: "USD", date: LUSAKA_DATE } });
    });
  });
});
