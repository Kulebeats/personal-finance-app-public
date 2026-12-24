import { randomUUID } from "node:crypto";
import { and, eq, gte, lte } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountBalanceSnapshots, accounts, auditLogs, dataImports, householdFxRateOverrides, households, outboxEvents,
  providerFxQuotes, transactions, users,
} from "@shared/schema";
import {
  createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold,
} from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

const february = "2027-02-28";
const march = "2027-03-01";
const beforeLusakaMidnight = "2027-02-28T21:59:59.999Z";
const atLusakaMidnight = "2027-02-28T22:00:00Z";
const atUtcMidnight = "2027-03-01T00:00:00Z";

let fixture: SignedHousehold;

function setInstant(instant: string) {
  vi.mocked(calendarClock.now).mockReturnValue(new Date(instant));
}

async function setZone(timeZone: string | null) {
  await db.update(households).set({ timeZone }).where(eq(households.id, fixture.householdId));
}

function get(path: string) {
  return request(fixture.app).get(path).set(fixture.headers);
}

function post(path: string, body: object) {
  return request(fixture.app).post(path).set(fixture.headers).send(body);
}

function summary(accountId: string, startDate: string, endDate = startDate) {
  return get("/api/transactions/summary").query({ accountId, startDate, endDate });
}

function expense(accountId: string, date: string, amount: string, currency: string) {
  return post("/api/transactions", {
    accountId, date, type: "expense", name: "Synthetic NEW-33 expense",
    amount: { amount, currency }, idempotencyKey: randomUUID(),
  });
}

async function snapshot() {
  const { householdId, userId } = fixture;
  return {
    accounts: await db.select().from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    postings: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    history: await db.select({ row: accountBalanceSnapshots }).from(accountBalanceSnapshots)
      .innerJoin(accounts, eq(accounts.id, accountBalanceSnapshots.accountId))
      .where(eq(accounts.householdId, householdId)).orderBy(accountBalanceSnapshots.id),
    rates: await db.select().from(householdFxRateOverrides)
      .where(eq(householdFxRateOverrides.householdId, householdId)).orderBy(householdFxRateOverrides.id),
    imports: await db.select().from(dataImports).where(eq(dataImports.householdId, householdId)).orderBy(dataImports.id),
    audit: await db.select().from(auditLogs).where(eq(auditLogs.userId, userId)).orderBy(auditLogs.id),
    events: await db.select({ id: outboxEvents.id, payload: outboxEvents.payload }).from(outboxEvents)
      .where(eq(outboxEvents.householdId, householdId)).orderBy(outboxEvents.id),
  };
}

function totals(count: number, first: string | null, last: string | null, expenses = "0.00", largest = expenses) {
  const money = (amount: string) => ({ amount, currency: "ZMW" });
  return {
    success: true,
    data: {
      currency: "ZMW", transactionCount: count, firstTransactionDate: first, lastTransactionDate: last,
      totalIncome: money("0.00"), totalExpenses: money(expenses),
      netFlow: money(expenses === "0.00" ? expenses : "-" + expenses),
      largestIncome: money("0.00"), largestExpense: money(largest),
    },
  };
}

describe("NEW-33 signed transaction summary household day", () => {
  beforeEach(async () => {
    fixture = await createSignedHousehold("new33-summary-day", "ZMW");
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(beforeLusakaMidnight));
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture?.cleanup(undefined, true);
  });

  it("counts a March expense at Lusaka midnight, converts each posting day, and leaves stored balances alone", async () => {
    await setZone("Africa/Lusaka");
    await stepUpSignedHousehold(fixture);
    const source = await insertAccount(fixture, { name: "NEW-33 USD source", currency: "USD" });
    const destination = await insertAccount(fixture, { name: "NEW-33 USD destination", currency: "USD" });
    await db.insert(accountBalanceSnapshots).values({ accountId: source, date: february, balance: "100.00" });
    await db.insert(householdFxRateOverrides).values([
      { householdId: fixture.householdId, actorUserId: fixture.userId, fromCurrency: "USD", toCurrency: "ZMW",
        effectiveDate: february, validThrough: february, rate: "20" },
      { householdId: fixture.householdId, actorUserId: fixture.userId, fromCurrency: "USD", toCurrency: "ZMW",
        effectiveDate: march, validThrough: march, rate: "25" },
    ]);

    const imported = await post("/api/accounts/" + source + "/transactions/import", {
      adjustBalance: false,
      transactions: [{ date: february, merchant: "Synthetic NEW-33 history-only expense", amount: "-2.50" }],
    }).expect(200);
    expect(imported.body.data).toMatchObject({ imported: 1, skipped: 0 });
    const marchExpense = await expense(source, march, "5.00", "USD").expect(201);
    const transfer = await post("/api/transactions/transfer", {
      fromAccountId: source, toAccountId: destination, date: march, name: "Synthetic NEW-33 paired transfer",
      amount: { amount: "13.00", currency: "USD" }, idempotencyKey: randomUUID(),
    }).expect(201);

    const booked = await snapshot();
    expect(booked.postings).toHaveLength(4);
    expect(booked.postings).toEqual(expect.arrayContaining([
      expect.objectContaining({ date: february, accountId: source, amount: "2.50", currency: "USD",
        type: "expense", source: "csv_import", postingMode: "history_only", postedBalanceDelta: "0.00" }),
      expect.objectContaining({ id: marchExpense.body.data.id, date: march, accountId: source,
        type: "expense", amount: "5.00", currency: "USD" }),
      expect.objectContaining({ id: transfer.body.data.outflow.id, date: march, accountId: source, type: "transfer" }),
      expect.objectContaining({ id: transfer.body.data.inflow.id, date: march, accountId: destination, type: "transfer" }),
    ]));
    expect(Object.fromEntries(booked.accounts.map(row => [row.id, row.balance])))
      .toEqual({ [source]: "82.00", [destination]: "113.00" });
    expect(booked.imports).toMatchObject([{ accountId: source, strategy: "history_only", importedCount: 1 }]);
    expect(booked.history).toMatchObject([{ row: { accountId: source, date: february, balance: "100.00" } }]);

    const list = await get("/api/transactions").query({ accountId: source, startDate: march, endDate: march }).expect(200);
    expect(list.body.data.map((row: { id: string }) => row.id).sort())
      .toEqual([marchExpense.body.data.id, transfer.body.data.outflow.id].sort());

    expect((await summary(source, february, march).expect(200)).body).toMatchObject(totals(1, february, february, "50.00"));
    expect((await summary(destination, march).expect(200)).body).toMatchObject(totals(0, null, null));
    expect(await snapshot()).toEqual(booked);

    setInstant(atLusakaMidnight);
    expect((await summary(source, february, march).expect(200)).body)
      .toMatchObject(totals(3, february, march, "175.00", "125.00"));
    expect((await summary(destination, march).expect(200)).body).toMatchObject(totals(1, march, march));
    expect((await summary(source, february).expect(200)).body).toMatchObject(totals(1, february, february, "50.00"));
    expect(await snapshot()).toEqual(booked);
  });

  it("returns an empty wholly future period without FX and refuses its unquoted posting once reached", async () => {
    await setZone("Africa/Lusaka");
    const currency = "NAD";
    const accountId = await insertAccount(fixture, { currency });
    const quotes = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
      eq(providerFxQuotes.fromCurrency, currency), eq(providerFxQuotes.toCurrency, "ZMW"),
      lte(providerFxQuotes.effectiveDate, march), gte(providerFxQuotes.validThrough, march),
    ));
    expect(quotes).toEqual([]);
    await expense(accountId, march, "7.00", currency).expect(201);
    const booked = await snapshot();
    expect(booked.rates).toEqual([]);

    expect((await summary(accountId, march).expect(200)).body).toMatchObject(totals(0, null, null));
    const inverted = await summary(accountId, march, february).expect(400);
    expect(inverted.body.error).toMatchObject({
      code: "VALIDATION_ERROR", fields: [{ field: "dateRange", message: "Date range is reversed" }],
    });

    setInstant(atLusakaMidnight);
    const refused = await summary(accountId, march).expect(422);
    expect(refused.body).toMatchObject({
      success: false,
      error: {
        code: "FINANCIAL_DATA_UNAVAILABLE",
        message: "No trusted NAD to ZMW exchange rate is available for " + march + ".",
      },
    });
    expect(refused.body.data).toBeUndefined();
    expect(await snapshot()).toEqual(booked);
  });

  it("uses UTC for a null household zone and refuses a malformed stored zone", async () => {
    await setZone(null);
    await db.update(users).set({ timezone: "Africa/Lusaka" }).where(eq(users.id, fixture.userId));
    const accountId = await insertAccount(fixture);
    await expense(accountId, march, "9.00", "ZMW").expect(201);
    const booked = await snapshot();

    setInstant(atLusakaMidnight);
    expect((await summary(accountId, march).expect(200)).body).toMatchObject(totals(0, null, null));
    setInstant(atUtcMidnight);
    expect((await summary(accountId, march).expect(200)).body).toMatchObject(totals(1, march, march, "9.00"));

    await setZone("Invalid/Legacy_Zone");
    const refused = await summary(accountId, march).expect(422);
    expect(refused.body).toMatchObject({ success: false, error: { code: "HOUSEHOLD_CALENDAR_UNAVAILABLE" } });
    expect(refused.body.data).toBeUndefined();
    expect(await snapshot()).toEqual(booked);
  });
});
