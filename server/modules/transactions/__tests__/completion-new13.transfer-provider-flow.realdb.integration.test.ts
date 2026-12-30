import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accounts, auditLogs, fxRates, householdFxRateOverrides, households, outboxEvents, providerFxQuotes,
  transactionCreateOwnerIntents, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../../core/calculations";
import { db } from "../../../db";
import { calendarClock, householdToday } from "../../../services/householdCalendarToday";
import { readPreparedTransfer, TransferCreateRequest } from "../../../services/TransferCreateRequest";
import { providerFlowObservation } from "../../../testing/fixtures/provider-flow-observation";

// Rare supported currencies and historical days keep shared FX fixtures disjoint between suites.
const fromCurrency = "MUR";
const toCurrency = "PEN";
const householdCurrency = "ZMW";
const sourceDay = "2007-11-19";
const targetDay = "2007-11-20";
const sourceQuoteId = randomUUID();
const targetQuoteId = randomUUID();
const compatibilityId = randomUUID();
const precisionRate = "1.000000000001";
const precisionQuotes = [
  { path: "direct source", date: "2007-11-21", quotedCurrency: fromCurrency, quoteId: randomUUID() },
  { path: "derived target", date: "2007-11-22", quotedCurrency: toCurrency, quoteId: randomUUID() },
];
// The exact products straddle the half-cent. Precision 20 falsely ties the first.
// Truncating the provider rate to the manual leg rate leaves the second at its native amount.
const precisionAmounts = [
  { position: "below", amount: "4999999999.99", convertedAmount: "4999999999.99" }, // 4999999999.99499999999999
  { position: "above", amount: "5000000000.01", convertedAmount: "5000000000.02" }, // 5000000000.01500000000001
];
const precisionCases = precisionQuotes.flatMap(({ path, date }) => precisionAmounts.map(term => ({ path, date, ...term })));
const outgoing = { amount: "10.00", currency: fromCurrency };
const incoming = { amount: "12.00", currency: toCurrency };
const transferPath = "/api/transactions/transfer";

let fixture: SignedHousehold | undefined;
let overrideId: string | undefined;

async function seedSharedRates() {
  const currencies = [fromCurrency, toCurrency];
  const fixtureDays = [sourceDay, targetDay, ...precisionQuotes.map(({ date }) => date)];
  await db.transaction(async tx => {
    const providerCollisions = await tx.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
      inArray(providerFxQuotes.fromCurrency, currencies), eq(providerFxQuotes.toCurrency, householdCurrency),
      lte(providerFxQuotes.effectiveDate, fixtureDays.at(-1)!), gte(providerFxQuotes.validThrough, sourceDay),
    ));
    const compatibilityCollisions = await tx.select({ id: fxRates.id }).from(fxRates).where(and(
      inArray(fxRates.fromCurrency, currencies), eq(fxRates.toCurrency, householdCurrency),
      inArray(fxRates.date, fixtureDays),
    ));
    expect(providerCollisions, "existing provider observations covering the fixture dates").toEqual([]);
    expect(compatibilityCollisions, "existing compatibility rows on fixture dates").toEqual([]);

    await tx.insert(providerFxQuotes).values([
      providerFlowObservation({ id: sourceQuoteId, fromCurrency, toCurrency: householdCurrency, effectiveDate: sourceDay, rate: "2.25" }),
      providerFlowObservation({ id: targetQuoteId, fromCurrency: toCurrency, toCurrency: householdCurrency, effectiveDate: targetDay, rate: "3.25" }),
      ...precisionQuotes.map(({ date, quotedCurrency, quoteId }) => providerFlowObservation({
        id: quoteId, fromCurrency: quotedCurrency, toCurrency: householdCurrency, effectiveDate: date, rate: precisionRate,
      })),
    ]);
    await tx.insert(fxRates).values({ id: compatibilityId, fromCurrency, toCurrency: householdCurrency,
      date: sourceDay, rate: "8.75", source: "manual" });
  });
}

async function snapshot(householdId: string) {
  return {
    legs: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    balances: await db.select({ id: accounts.id, currency: accounts.currency, balance: accounts.balance })
      .from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    events: await db.select({ id: outboxEvents.id, eventType: outboxEvents.eventType, payload: outboxEvents.payload }).from(outboxEvents)
      .where(and(eq(outboxEvents.householdId, householdId), eq(outboxEvents.aggregateType, "transaction"))).orderBy(outboxEvents.id),
    audits: await db.select().from(auditLogs)
      .where(and(eq(auditLogs.householdId, householdId), eq(auditLogs.entityType, "transaction"))).orderBy(auditLogs.id),
    receipts: await db.select().from(transactionCreateOwnerIntents).where(eq(transactionCreateOwnerIntents.householdId, householdId))
      .orderBy(transactionCreateOwnerIntents.transactionId),
  };
}

describe("NEW-13 signed transfer household conversion uses dated-flow FX", () => {
  beforeAll(async () => {
    setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates)));
    await seedSharedRates();
  }, 30_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await fixture?.cleanup(async () => {
        if (overrideId) await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.id, overrideId));
      }, true);
    } finally {
      fixture = undefined;
      overrideId = undefined;
    }
  });
  afterAll(async () => {
    try {
      await db.delete(providerFxQuotes).where(inArray(providerFxQuotes.id, [sourceQuoteId, targetQuoteId,
        ...precisionQuotes.map(({ quoteId }) => quoteId)]));
    } finally {
      await db.delete(fxRates).where(eq(fxRates.id, compatibilityId));
    }
  });

  it.each([
    { condition: "the provider observation over a conflicting exact-day compatibility row", date: sourceDay, override: false, converted: "22.50" },
    { condition: "the household override over both shared sources", date: sourceDay, override: true, converted: "30.00" },
    { condition: "the target provider observation when the source observation has expired", date: targetDay, override: false, converted: "39.00" },
  ])("uses $condition", async ({ date, override, converted }) => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${date}T12:00:00Z`));
    const owner = fixture = await createSignedHousehold("new13-transfer-provider-flow", householdCurrency);
    const { app, headers, householdId, userId } = owner;
    await stepUpSignedHousehold(owner);
    expect(await householdToday(db, householdId)).toBe(date);
    if (override) {
      overrideId = randomUUID();
      await db.insert(householdFxRateOverrides).values({ id: overrideId, householdId, actorUserId: userId, fromCurrency,
        toCurrency: householdCurrency, effectiveDate: date, validThrough: date, rate: "3.00" });
    }
    const fromAccountId = await insertAccount(owner, { currency: fromCurrency });
    const toAccountId = await insertAccount(owner, { currency: toCurrency, initialBalance: "0.00", balance: "0.00" });
    const terms = { fromAccountId, toAccountId, date, name: "Synthetic dated-flow transfer", amount: outgoing,
      fxRate: "1.20", fxSource: "manual", idempotencyKey: randomUUID() };
    const post = () => request(app).post(transferPath).set(headers).send(terms);
    const booked = await post().expect(201);
    const { outflow, inflow } = booked.body.data;
    const expected = {
      outflow: { id: outflow.id, accountId: fromAccountId, date, type: "transfer", amount: outgoing },
      inflow: { id: inflow.id, accountId: toAccountId, date, type: "transfer", amount: incoming },
    };
    expect(booked.body).toMatchObject({ success: true, isDuplicate: false, data: expected });
    const committed = await snapshot(householdId);
    expect(committed.legs.map(leg => leg.id)).toEqual([outflow.id, inflow.id].sort());
    for (const [wire, isTransferIn] of [[expected.outflow, false], [expected.inflow, true]] as const) {
      const row = committed.legs.find(leg => leg.id === wire.id);
      expect(row).toMatchObject({ id: wire.id, accountId: wire.accountId, date, type: "transfer", isTransferIn,
        ...wire.amount, postedBalanceDelta: isTransferIn ? wire.amount.amount : `-${wire.amount.amount}`,
        fxRate: "1.20000000", fxBaseCurrency: fromCurrency, fxQuoteCurrency: toCurrency });
      expect.soft(row?.convertedAmount, `${wire.amount.currency} leg's ZMW conversion`).toBe(converted);
      const detail = await request(app).get(`/api/transactions/${wire.id}`).set(headers).expect(200);
      expect(detail.body).toMatchObject({ success: true, data: wire });
    }
    expect(committed.balances).toHaveLength(2);
    expect(committed.balances).toEqual(expect.arrayContaining([
      { id: fromAccountId, currency: fromCurrency, balance: "90.00" },
      { id: toAccountId, currency: toCurrency, balance: "12.00" },
    ]));
    const replay = await post().expect(200);
    expect(replay.body).toMatchObject({ success: true, isDuplicate: true, data: expected });
    expect(await snapshot(householdId)).toEqual(committed);
  }, 30_000);

  it.each(precisionCases)("rounds the $path provider conversion for both stored legs $position the half-cent", async ({ date, amount, convertedAmount }) => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${date}T12:00:00Z`));
    const owner = fixture = await createSignedHousehold("new13-transfer-exact-cent", householdCurrency);
    await stepUpSignedHousehold(owner);
    expect(await householdToday(db, owner.householdId)).toBe(date);

    const fromAccountId = await insertAccount(owner, { currency: fromCurrency, initialBalance: amount, balance: amount });
    const toAccountId = await insertAccount(owner, { currency: toCurrency, initialBalance: "0.00", balance: "0.00" });
    const terms = { fromAccountId, toAccountId, date, name: "Synthetic exact-cent transfer",
      amount: { amount, currency: fromCurrency }, fxRate: "1", fxSource: "manual", idempotencyKey: randomUUID() };
    const post = () => request(owner.app).post(transferPath).set(owner.headers).send(terms);
    const booked = await post().expect(201);
    const { outflow, inflow } = booked.body.data;
    const committed = await snapshot(owner.householdId);
    expect(committed.legs.map(leg => leg.id)).toEqual([outflow.id, inflow.id].sort());
    for (const [id, accountId, currency, isTransferIn] of [
      [outflow.id, fromAccountId, fromCurrency, false], [inflow.id, toAccountId, toCurrency, true],
    ] as const) {
      const row = committed.legs.find(leg => leg.id === id);
      expect(row).toMatchObject({ accountId, amount, currency, isTransferIn, fxRate: "1.00000000",
        postedBalanceDelta: isTransferIn ? amount : `-${amount}` });
      expect.soft(row?.convertedAmount, `${currency} leg's ZMW conversion`).toBe(convertedAmount);
    }
    expect(committed.balances).toEqual(expect.arrayContaining([
      { id: fromAccountId, currency: fromCurrency, balance: "0.00" },
      { id: toAccountId, currency: toCurrency, balance: amount },
    ]));
    const replay = await post().expect(200);
    expect(replay.body).toMatchObject({ success: true, isDuplicate: true, data: { outflow: { id: outflow.id }, inflow: { id: inflow.id } } });
    expect(await snapshot(owner.householdId)).toEqual(committed);
  }, 30_000);

  it("does not book a stale ZMW quote when signed settings change the empty household to USD", async () => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${sourceDay}T12:00:00Z`));
    const owner = fixture = await createSignedHousehold("new13-transfer-base-race", householdCurrency);
    const { app, headers, householdId } = owner;
    await stepUpSignedHousehold(owner);
    const fromAccountId = await insertAccount(owner, { currency: fromCurrency });
    const toAccountId = await insertAccount(owner, { currency: "USD", initialBalance: "0.00", balance: "0.00" });
    const idempotencyKey = randomUUID();
    const terms = { fromAccountId, toAccountId, date: sourceDay, name: "Synthetic first transfer",
      amount: outgoing, fxRate: "1.20", fxSource: "manual", idempotencyKey };
    const post = () => request(app).post(transferPath).set(headers).send(terms).timeout(10_000);
    const before = await snapshot(householdId);
    expect(before).toMatchObject({ legs: [], audits: [], events: [], receipts: [] });

    const quoteReady = Promise.withResolvers<TransferCreateRequest>();
    const resume = Promise.withResolvers<void>();
    const prepare = TransferCreateRequest.prepare.bind(TransferCreateRequest);
    // Pause after the real calculation returns and before the caller enters the posting transaction.
    vi.spyOn(TransferCreateRequest, "prepare").mockImplementationOnce(async (...args) => {
      const prepared = await prepare(...args);
      quoteReady.resolve(prepared);
      await resume.promise;
      return prepared;
    });
    const pending = post().then(response => response);
    try {
      const prepared = await Promise.race([quoteReady.promise, pending.then(response => {
        throw new Error(`Transfer returned ${response.status} before its prepared quote was held`);
      })]);
      expect(readPreparedTransfer(prepared).posting.convertedAmount).toBe("22.50");
      const updated = await request(app).put("/api/household/general").set(headers)
        .send({ currency: "USD" }).timeout(10_000).expect(200);
      expect(updated.body.data.household.currency).toBe("USD");
      const [household] = await db.select({ currency: households.currency }).from(households).where(eq(households.id, householdId));
      expect(household.currency).toBe("USD");
      expect(await snapshot(householdId)).toEqual(before);
    } finally {
      resume.resolve();
      await Promise.allSettled([pending]);
    }

    const first = await pending;
    expect([201, 409]).toContain(first.status);
    if (first.status === 409) expect(await snapshot(householdId)).toEqual(before);
    const booked = first.status === 409 ? await post().expect(201) : first;
    const { outflow, inflow } = booked.body.data;
    expect(booked.body).toMatchObject({ success: true, isDuplicate: false });
    const committed = await snapshot(householdId);
    expect(committed.legs.map(leg => leg.id)).toEqual([outflow.id, inflow.id].sort());
    expect(committed.legs.find(leg => leg.id === outflow.id)).toMatchObject({ accountId: fromAccountId,
      currency: fromCurrency, amount: "10.00", postedBalanceDelta: "-10.00", convertedAmount: "12.00" });
    expect(committed.legs.find(leg => leg.id === inflow.id)).toMatchObject({ accountId: toAccountId,
      currency: "USD", amount: "12.00", postedBalanceDelta: "12.00", convertedAmount: "12.00" });
    expect(committed.balances).toEqual(expect.arrayContaining([
      { id: fromAccountId, currency: fromCurrency, balance: "90.00" },
      { id: toAccountId, currency: "USD", balance: "12.00" },
    ]));
    expect(committed.events.map(event => event.payload)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: outflow.id }), expect.objectContaining({ id: inflow.id }),
    ]));
    expect(committed.events).toHaveLength(2);
    expect(committed.audits).toMatchObject([{ entityId: outflow.id, action: "CREATE" }]);
    expect(committed.receipts).toMatchObject([{ transactionId: outflow.id, transferInflowId: inflow.id, idempotencyKey }]);
    const replay = await post().expect(200);
    expect(replay.body).toMatchObject({ success: true, isDuplicate: true, data: { outflow: { id: outflow.id }, inflow: { id: inflow.id } } });
    expect(await snapshot(householdId)).toEqual(committed);
  }, 30_000);
});
