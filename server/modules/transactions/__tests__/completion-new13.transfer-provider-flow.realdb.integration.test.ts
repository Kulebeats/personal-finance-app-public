import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accounts, fxRates, householdFxRateOverrides, outboxEvents, providerFxQuotes, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../../core/calculations";
import { db } from "../../../db";
import { calendarClock, householdToday } from "../../../services/householdCalendarToday";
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
const outgoing = { amount: "10.00", currency: fromCurrency };
const incoming = { amount: "12.00", currency: toCurrency };
const transferPath = "/api/transactions/transfer";

let fixture: SignedHousehold | undefined;
let overrideId: string | undefined;

async function seedSharedRates() {
  const currencies = [fromCurrency, toCurrency];
  await db.transaction(async tx => {
    const providerCollisions = await tx.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(and(
      inArray(providerFxQuotes.fromCurrency, currencies), eq(providerFxQuotes.toCurrency, householdCurrency),
      lte(providerFxQuotes.effectiveDate, targetDay), gte(providerFxQuotes.validThrough, sourceDay),
    ));
    const compatibilityCollisions = await tx.select({ id: fxRates.id }).from(fxRates).where(and(
      inArray(fxRates.fromCurrency, currencies), eq(fxRates.toCurrency, householdCurrency),
      inArray(fxRates.date, [sourceDay, targetDay]),
    ));
    expect(providerCollisions, "existing provider observations covering the fixture dates").toEqual([]);
    expect(compatibilityCollisions, "existing compatibility rows on fixture dates").toEqual([]);

    await tx.insert(providerFxQuotes).values([
      providerFlowObservation({ id: sourceQuoteId, fromCurrency, toCurrency: householdCurrency, effectiveDate: sourceDay, rate: "2.25" }),
      providerFlowObservation({ id: targetQuoteId, fromCurrency: toCurrency, toCurrency: householdCurrency, effectiveDate: targetDay, rate: "3.25" }),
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
      await db.delete(providerFxQuotes).where(inArray(providerFxQuotes.id, [sourceQuoteId, targetQuoteId]));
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
});
