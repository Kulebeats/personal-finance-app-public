import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, fxRates, householdFxRateOverrides, outboxEvents, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../../core/calculations";
import { db } from "../../../db";
import { calendarClock, householdToday } from "../../../services/householdCalendarToday";

const transactionPath = "/api/transactions";
const transferPath = `${transactionPath}/transfer`;
const historicalDay = "2026-03-12";
const today = "2026-04-02";
const instant = (day: string) => new Date(`${day}T12:00:00Z`);
const transferName = "Synthetic dated EUR to USD transfer";
const legRate = "1.20";
const initial = { outgoing: "10.00", incoming: "12.00", sourceBalance: "90.00" };
const enlarged = { outgoing: "20.00", incoming: "24.00", sourceBalance: "80.00" };
const eur = (amount: string) => ({ amount, currency: "EUR" });
const usd = (amount: string) => ({ amount, currency: "USD" });

type Leg = { id: string; updatedAt: string };
type Pair = { outflow: Leg; inflow: Leg };

let fixture: SignedHousehold | undefined;
let fromAccountId: string;
let toAccountId: string;
const owner = () => fixture!;

async function snapshot() {
  const { householdId } = owner();
  return {
    legs: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    balances: await db.select({ id: accounts.id, currency: accounts.currency, balance: accounts.balance })
      .from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    events: await db.select({ id: outboxEvents.id, eventType: outboxEvents.eventType, payload: outboxEvents.payload })
      .from(outboxEvents).where(and(eq(outboxEvents.householdId, householdId), eq(outboxEvents.aggregateType, "transaction")))
      .orderBy(outboxEvents.id),
  };
}

function wireLegs(pair: Pair, date: string, native: typeof initial) {
  return {
    outflow: { id: pair.outflow.id, date, accountId: fromAccountId, type: "transfer", amount: eur(native.outgoing) },
    inflow: { id: pair.inflow.id, date, accountId: toAccountId, type: "transfer", amount: usd(native.incoming) },
  };
}

function expectBooked(state: Awaited<ReturnType<typeof snapshot>>, pair: Pair, date: string, native: typeof initial, convertedAmount: string) {
  expect(state.legs.map(leg => leg.id)).toEqual([pair.outflow.id, pair.inflow.id].sort());
  const outflow = state.legs.find(leg => leg.id === pair.outflow.id);
  const inflow = state.legs.find(leg => leg.id === pair.inflow.id);
  const common = { date, name: transferName, type: "transfer", fxRate: "1.20000000", fxBaseCurrency: "EUR", fxQuoteCurrency: "USD" };
  expect(outflow).toMatchObject({ ...common, accountId: fromAccountId, transferAccountId: toAccountId,
    ...eur(native.outgoing), isTransferIn: false, postedBalanceDelta: `-${native.outgoing}` });
  expect(inflow).toMatchObject({ ...common, accountId: toAccountId, transferAccountId: fromAccountId,
    ...usd(native.incoming), isTransferIn: true, postedBalanceDelta: native.incoming });
  expect(outflow?.transferTransactionId).toEqual(expect.any(String));
  expect(inflow?.transferTransactionId).toBe(outflow?.transferTransactionId);
  expect.soft(outflow?.convertedAmount, `${date} outflow household conversion`).toBe(convertedAmount);
  expect.soft(inflow?.convertedAmount, `${date} inflow household conversion`).toBe(convertedAmount);
  expect(state.balances).toHaveLength(2);
  expect(state.balances).toEqual(expect.arrayContaining([
    { id: fromAccountId, currency: "EUR", balance: native.sourceBalance },
    { id: toAccountId, currency: "USD", balance: native.incoming },
  ]));
}

async function expectDetail(pair: Pair, date: string, native: typeof initial) {
  const { app, headers } = owner();
  const expected = wireLegs(pair, date, native);
  for (const side of ["outflow", "inflow"] as const) {
    const response = await request(app).get(`${transactionPath}/${pair[side].id}`).set(headers).expect(200);
    expect(response.body).toMatchObject({ success: true, data: { ...expected[side], updatedAt: pair[side].updatedAt } });
  }
}

async function book(date: string) {
  const { app, headers } = owner();
  const terms = { fromAccountId, toAccountId, date, name: transferName, amount: eur(initial.outgoing),
    fxRate: legRate, fxSource: "manual", idempotencyKey: randomUUID() };
  const post = () => request(app).post(transferPath).set(headers).send(terms);
  const response = await post().expect(201);
  const pair = response.body.data as Pair;
  for (const leg of [pair.outflow, pair.inflow]) expect(Number.isFinite(Date.parse(leg.updatedAt))).toBe(true);
  expect(response.body).toMatchObject({ success: true, isDuplicate: false, data: wireLegs(pair, date, initial) });
  return { pair, post };
}

describe("NEW-35 signed transfers use household FX from the transaction day", () => {
  beforeAll(() => setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates))));

  beforeEach(async () => {
    fixture = undefined;
    vi.spyOn(calendarClock, "now").mockReturnValue(instant(today));
    fixture = await createSignedHousehold("new35-transfer-rate-day", "ZMW");
    await stepUpSignedHousehold(fixture);
    const { householdId, userId } = fixture;
    expect(await householdToday(db, householdId)).toBe(today);
    await db.insert(householdFxRateOverrides).values([
      { householdId, actorUserId: userId, fromCurrency: "EUR", toCurrency: "ZMW",
        effectiveDate: historicalDay, validThrough: historicalDay, rate: "30" },
      { householdId, actorUserId: userId, fromCurrency: "EUR", toCurrency: "ZMW",
        effectiveDate: today, validThrough: today, rate: "40" },
    ]);
    fromAccountId = await insertAccount(fixture, { currency: "EUR" });
    toAccountId = await insertAccount(fixture, { currency: "USD", initialBalance: "0.00", balance: "0.00" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture?.cleanup(undefined, true);
  });

  it.each([
    { condition: "on the current household day", date: today, convertedAmount: "400.00" },
    { condition: "on the historical transaction day", date: historicalDay, convertedAmount: "300.00" },
  ])("books the corresponding household conversion $condition and replays the same pair", async ({ date, convertedAmount }) => {
    const { pair, post } = await book(date);
    const created = await snapshot();
    expectBooked(created, pair, date, initial, convertedAmount);
    const replay = await post().expect(200);
    expect(replay.body).toMatchObject({ success: true, isDuplicate: true, data: wireLegs(pair, date, initial) });
    await expectDetail(pair, date, initial);
    expect(await snapshot()).toEqual(created);
  }, 30_000);

  it("revalues both legs of a backdated transfer after an amount-only edit", async () => {
    // Establish the original on its own day. Only the edit runs with a newer rate in effect.
    vi.mocked(calendarClock.now).mockReturnValue(instant(historicalDay));
    const { pair } = await book(historicalDay);
    expectBooked(await snapshot(), pair, historicalDay, initial, "300.00");
    await expectDetail(pair, historicalDay, initial);
    vi.mocked(calendarClock.now).mockReturnValue(instant(today));
    const { app, headers, householdId } = owner();
    expect(await householdToday(db, householdId)).toBe(today);

    const edit = () => request(app).put(`${transferPath}/${pair.outflow.id}`).set(headers).send({
      fromAccountId, toAccountId, amount: eur(enlarged.outgoing), fxRate: legRate,
      expectedUpdatedAt: pair.outflow.updatedAt,
    });
    const response = await edit().expect(200);
    const editedPair = response.body.data as Pair;
    expect(response.body).toMatchObject({ success: true, data: wireLegs(pair, historicalDay, enlarged) });
    expect(Date.parse(editedPair.outflow.updatedAt)).toBeGreaterThan(Date.parse(pair.outflow.updatedAt));
    expect(editedPair.inflow.updatedAt).toBe(editedPair.outflow.updatedAt);
    const edited = await snapshot();
    expectBooked(edited, pair, historicalDay, enlarged, "600.00");
    await expectDetail(editedPair, historicalDay, enlarged);

    // A paired edit has a version precondition rather than a create replay key.
    await edit().expect(409);
    expect(await snapshot()).toEqual(edited);
  }, 30_000);

  it("revalues both legs when only the transfer date changes", async () => {
    const { app, headers, householdId } = owner();
    vi.mocked(calendarClock.now).mockReturnValue(instant(historicalDay));
    expect(await householdToday(db, householdId)).toBe(historicalDay);
    const { pair } = await book(historicalDay);
    expectBooked(await snapshot(), pair, historicalDay, initial, "300.00");
    await expectDetail(pair, historicalDay, initial);

    vi.mocked(calendarClock.now).mockReturnValue(instant(today));
    expect(await householdToday(db, householdId)).toBe(today);
    const editDate = (leg: Leg, date: string) => request(app).put(`${transferPath}/${leg.id}`).set(headers).send({
      fromAccountId, toAccountId, amount: eur(initial.outgoing), fxRate: legRate, fxSource: "manual",
      date, expectedUpdatedAt: leg.updatedAt,
    });
    const response = await editDate(pair.outflow, today).expect(200);
    const editedPair = response.body.data as Pair;
    expect(response.body).toMatchObject({ success: true, data: wireLegs(pair, today, initial) });
    expect(Date.parse(editedPair.outflow.updatedAt)).toBeGreaterThan(
      Math.max(Date.parse(pair.outflow.updatedAt), Date.parse(pair.inflow.updatedAt)),
    );
    expect(editedPair.inflow.updatedAt).toBe(editedPair.outflow.updatedAt);
    const edited = await snapshot();
    expectBooked(edited, pair, today, initial, "400.00");
    await expectDetail(editedPair, today, initial);

    await editDate(pair.inflow, historicalDay).expect(409);
    expect(await snapshot()).toEqual(edited);
  }, 30_000);

  it("requires one explicit date to revalue a legacy pair booked on different days", async () => {
    const { app, headers, householdId } = owner();
    const { pair } = await book(historicalDay);
    // Model a legacy pair with split dates and its existing posting receipts.
    await db.update(transactions).set({ date: today })
      .where(and(eq(transactions.id, pair.inflow.id), eq(transactions.householdId, householdId)));
    const before = await snapshot();
    expect(before.legs.find(leg => leg.id === pair.outflow.id)).toMatchObject({
      date: historicalDay, convertedAmount: "300.00",
    });
    expect(before.legs.find(leg => leg.id === pair.inflow.id)).toMatchObject({
      date: today, convertedAmount: "300.00",
    });

    const changeAmount = (leg: Leg, date?: string) => request(app).put(`${transferPath}/${leg.id}`).set(headers).send({
      fromAccountId, toAccountId, amount: eur(enlarged.outgoing), fxRate: legRate,
      date, expectedUpdatedAt: leg.updatedAt,
    });
    for (const leg of [pair.outflow, pair.inflow]) {
      const refused = await changeAmount(leg).expect(400);
      expect(refused.body).toMatchObject({
        success: false, error: { code: "VALIDATION_ERROR", fields: [{ field: "date" }] },
      });
      expect(await snapshot()).toEqual(before);
    }

    const corrected = await changeAmount(pair.outflow, today).expect(200);
    expect(corrected.body).toMatchObject({ success: true, data: wireLegs(pair, today, enlarged) });
    expectBooked(await snapshot(), pair, today, enlarged, "800.00");
    await expectDetail(corrected.body.data as Pair, today, enlarged);
  }, 30_000);
});
