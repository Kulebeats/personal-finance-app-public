import { randomUUID } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, auditLogs, households, outboxEvents, transactionCreateOwnerIntents, transactions } from "@shared/schema";
import {
  createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold,
} from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

const transferPath = "/api/transactions/transfer";
const leapDay = "2028-02-29T21:30:00Z";
const afterLusakaMidnight = "2028-02-29T22:30:00Z";
const anniversary = "2029-02-28";
const dayAfterAnniversary = "2029-03-01";
const nextDay = "2029-03-02";

let fixture: SignedHousehold;
let fromAccountId: string;

type PairLeg = { id: string; transferTransactionId: string; updatedAt: string };
type Pair = { outflow: PairLeg; inflow: PairLeg };

function post(body: object) {
  return request(fixture.app).post(transferPath).set(fixture.headers).send(body);
}

function edit(id: string, body: object) {
  return request(fixture.app).put(transferPath + "/" + id).set(fixture.headers).send(body);
}

function terms(toAccountId: string, amount = "25.00") {
  return { fromAccountId, toAccountId, amount: { amount, currency: "ZMW" }, name: "Synthetic VAL-04 transfer" };
}

function expectDateRefused(response: request.Response) {
  expect(response.body).toMatchObject({
    success: false, error: {
      code: "VALIDATION_ERROR",
      fields: [{ field: "date", message: "Choose " + anniversary + " or an earlier date." }],
    },
  });
}

async function snapshot() {
  const { householdId, userId } = fixture;
  return {
    accounts: await db.select().from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    legs: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    audits: await db.select().from(auditLogs).where(and(
      eq(auditLogs.entityType, "transaction"), or(eq(auditLogs.householdId, householdId), eq(auditLogs.userId, userId)),
    )).orderBy(auditLogs.id),
    intents: await db.select().from(transactionCreateOwnerIntents)
      .where(eq(transactionCreateOwnerIntents.householdId, householdId)).orderBy(transactionCreateOwnerIntents.transactionId),
    events: await db.select({ id: outboxEvents.id, kind: outboxEvents.eventType,
      aggregateId: outboxEvents.aggregateId, payload: outboxEvents.payload })
      .from(outboxEvents).where(and(eq(outboxEvents.householdId, householdId), eq(outboxEvents.aggregateType, "transaction")))
      .orderBy(outboxEvents.id),
  };
}
type State = Awaited<ReturnType<typeof snapshot>>;

function expectLegs(state: State, pair: Pair, date: string, body: ReturnType<typeof terms>,
  destination = body.amount) {
  expect(pair.outflow.id).not.toBe(pair.inflow.id);
  const common = { date, name: body.name, type: "transfer", deletedAt: null, ownerUserId: fixture.userId,
    transferTransactionId: pair.outflow.transferTransactionId, postingMode: "posted", postedAccountIsAsset: true };
  expect(state.legs).toHaveLength(2);
  expect(state.legs.find((leg) => leg.id === pair.outflow.id)).toMatchObject({
    ...common, accountId: body.fromAccountId, transferAccountId: body.toAccountId, isTransferIn: false,
    amount: body.amount.amount, currency: body.amount.currency, postedBalanceDelta: "-" + body.amount.amount,
  });
  expect(state.legs.find((leg) => leg.id === pair.inflow.id)).toMatchObject({
    ...common, accountId: body.toAccountId, transferAccountId: body.fromAccountId, isTransferIn: true,
    amount: destination.amount, currency: destination.currency, postedBalanceDelta: destination.amount,
  });
}

function expectBalances(state: State, toAccountId: string, from: string, to: string) {
  const balances = Object.fromEntries(state.accounts.map((account) => [account.id, account.balance]));
  expect(balances).toEqual({ [fromAccountId]: from, [toAccountId]: to });
}

function expectCreation(state: State, pair: Pair, key: string) {
  expect(state.intents).toMatchObject([{
    operation: "transfer", idempotencyKey: key, actorUserId: fixture.userId, transactionId: pair.outflow.id,
    transferInflowId: pair.inflow.id, transferGroupId: pair.outflow.transferTransactionId,
  }]);
  expect(state.audits).toMatchObject([{
    action: "CREATE", entityId: pair.outflow.id, userId: fixture.userId, householdId: fixture.householdId,
    details: { isTransfer: true, newValue: { inflowTransactionId: pair.inflow.id } },
  }]);
  expect(state.events).toHaveLength(2);
  expect(state.events.map((event) => [event.kind, event.aggregateId])).toEqual(expect.arrayContaining([
    ["transaction.created", pair.outflow.id], ["transaction.created", pair.inflow.id],
  ]));
}

describe("VAL-04 signed paired transfer dates", () => {
  beforeEach(async () => {
    fixture = await createSignedHousehold("val04-transfer-dates", "ZMW");
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, fixture.householdId));
    await stepUpSignedHousehold(fixture);
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(leapDay));
    fromAccountId = await insertAccount(fixture);
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture?.cleanup(undefined, true);
  });

  it("dates a transfer sent without a date by the household's day, and replays it after midnight", async () => {
    const toAccountId = await insertAccount(fixture, { initialBalance: "0.00", balance: "0.00" });
    const body = { ...terms(toAccountId), idempotencyKey: randomUUID() };
    vi.mocked(calendarClock.now).mockReturnValue(new Date(afterLusakaMidnight));
    const created = await post(body).expect(201);
    const pair: Pair = created.body.data;
    const saved = await snapshot();
    expectLegs(saved, pair, "2028-03-01", body);

    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-03-01T22:30:00Z"));
    const replay = await post(body).expect(200);
    expect(replay.body).toMatchObject({ isDuplicate: true, data: { outflow: { id: pair.outflow.id }, inflow: { id: pair.inflow.id } } });
    expect((await snapshot()).legs).toEqual(saved.legs);
  });

  it("refuses day one beyond the clamped anniversary and retries a correction under the same key", async () => {
    const toAccountId = await insertAccount(fixture, { initialBalance: "0.00", balance: "0.00" });
    const key = randomUUID();
    const body = { ...terms(toAccountId), date: dayAfterAnniversary, idempotencyKey: key };
    const before = await snapshot();
    expect(before).toMatchObject({ legs: [], audits: [], intents: [], events: [] });
    expectBalances(before, toAccountId, "100.00", "0.00");

    expectDateRefused(await post(body).expect(400));
    expect(await snapshot()).toEqual(before);

    const corrected = { ...body, date: anniversary };
    const attempts = await Promise.all([post(corrected), post(corrected)]);
    const [replay, created] = attempts.sort((left, right) => left.status - right.status);
    expect([replay.status, created.status]).toEqual([200, 201]);
    expect(created.body).toMatchObject({ success: true, isDuplicate: false });
    const pair: Pair = created.body.data;
    expect(replay.body).toMatchObject({
      success: true, isDuplicate: true,
      data: { outflow: { id: pair.outflow.id, date: anniversary }, inflow: { id: pair.inflow.id, date: anniversary } },
    });
    const booked = await snapshot();
    expectLegs(booked, pair, anniversary, body);
    expectBalances(booked, toAccountId, "75.00", "25.00");
    expectCreation(booked, pair, key);
  });

  it("uses household midnight and replays the original cross-currency posting before checking its date", async () => {
    const toAccountId = await insertAccount(fixture, { currency: "USD", initialBalance: "0.00", balance: "0.00" });
    const key = randomUUID();
    const body = { ...terms(toAccountId), date: dayAfterAnniversary, idempotencyKey: key, fxRate: "0.05" };
    const before = await snapshot();
    expectDateRefused(await post(body).expect(400));
    expect(await snapshot()).toEqual(before);

    // Still Feb 29 in UTC, already March 1 in Lusaka.
    vi.mocked(calendarClock.now).mockReturnValue(new Date(afterLusakaMidnight));
    const created = await post(body).expect(201);
    expect(created.body.data).toMatchObject({
      outflow: { date: dayAfterAnniversary, amount: { amount: "25.00", currency: "ZMW" } },
      inflow: { date: dayAfterAnniversary, amount: { amount: "1.25", currency: "USD" } },
    });
    const pair: Pair = created.body.data;
    const booked = await snapshot();
    expectLegs(booked, pair, dayAfterAnniversary, body, { amount: "1.25", currency: "USD" });
    expectBalances(booked, toAccountId, "75.00", "1.25");
    expectCreation(booked, pair, key);

    vi.mocked(calendarClock.now).mockReturnValue(new Date(leapDay));
    const replay = await post(body).expect(200);
    expect(replay.body).toEqual({ ...created.body, isDuplicate: true });
    await post({ ...body, notes: "Different terms for the same key" }).expect(409);
    expectDateRefused(await post({ ...body, idempotencyKey: randomUUID() }).expect(400));
    expect(await snapshot()).toEqual(booked);
  });

  it("preserves omitted and echoed legacy dates, rejects a changed date and then edits both legs atomically", async () => {
    const toAccountId = await insertAccount(fixture, { initialBalance: "0.00", balance: "0.00" });
    const body = terms(toAccountId);
    vi.mocked(calendarClock.now).mockReturnValue(new Date(afterLusakaMidnight));
    const created = await post({ ...body, date: dayAfterAnniversary, idempotencyKey: randomUUID() }).expect(201);
    const pair: Pair = created.body.data;
    const selected = pair.inflow.id;

    vi.mocked(calendarClock.now).mockReturnValue(new Date(leapDay));
    for (const id of [pair.outflow.id, pair.inflow.id]) {
      const read = await request(fixture.app).get("/api/transactions/" + id).set(fixture.headers).expect(200);
      expect(read.body.data).toMatchObject({ id, date: dayAfterAnniversary });
    }
    const omitted = await edit(selected, {
      ...body, expectedUpdatedAt: pair.inflow.updatedAt, notes: "Omitted date",
    }).expect(200);
    const echoed = await edit(selected, {
      ...body, date: dayAfterAnniversary, expectedUpdatedAt: omitted.body.data.inflow.updatedAt, notes: "Echoed date",
    }).expect(200);
    const before = await snapshot();
    expectLegs(before, pair, dayAfterAnniversary, body);
    expect(before.legs.map((leg) => leg.notes)).toEqual(["Echoed date", "Echoed date"]);
    expectBalances(before, toAccountId, "75.00", "25.00");

    const changed = { ...terms(toAccountId, "30.00"), date: nextDay, notes: "Changed date and amount" };
    await edit(selected, { ...changed, expectedUpdatedAt: pair.inflow.updatedAt }).expect(409);
    const expectedUpdatedAt: string = echoed.body.data.inflow.updatedAt;
    expectDateRefused(await edit(selected, { ...changed, expectedUpdatedAt }).expect(400));
    expect(await snapshot()).toEqual(before);

    const corrected = await edit(selected, { ...changed, date: anniversary, expectedUpdatedAt }).expect(200);
    expect(corrected.body.data).toMatchObject({
      outflow: { id: pair.outflow.id, date: anniversary }, inflow: { id: selected, date: anniversary },
    });
    const saved = await snapshot();
    expectLegs(saved, pair, anniversary, changed);
    expectBalances(saved, toAccountId, "70.00", "30.00");
    expect(saved.intents).toEqual(before.intents);
    expect(saved.audits.filter((audit) => !before.audits.some((prior) => prior.id === audit.id))).toMatchObject([{
      action: "UPDATE", entityId: selected, userId: fixture.userId, householdId: fixture.householdId,
      details: { transfer: true, newValue: { date: anniversary, amount: "30.00" } },
    }]);
    const addedEvents = saved.events.filter((event) => !before.events.some((prior) => prior.id === event.id));
    expect(addedEvents).toHaveLength(2);
    expect(addedEvents.map((event) => event.aggregateId).sort()).toEqual([pair.outflow.id, selected].sort());
    for (const event of addedEvents) {
      expect(event).toMatchObject({ kind: "transaction.updated", payload: { changes: expect.arrayContaining(["date", "amount"]) } });
    }
  });

  it("treats an echoed date as a change if it would move the other locked leg past the limit", async () => {
    const toAccountId = await insertAccount(fixture, { initialBalance: "0.00", balance: "0.00" });
    const body = terms(toAccountId);
    const pair: Pair = (await post({ ...body, date: anniversary }).expect(201)).body.data;
    // Model a historical pair with different dates and its existing posting receipts.
    await db.update(transactions).set({ date: dayAfterAnniversary })
      .where(and(eq(transactions.id, pair.inflow.id), eq(transactions.householdId, fixture.householdId)));
    const before = await snapshot();
    expect(before.legs.find((leg) => leg.id === pair.outflow.id)?.date).toBe(anniversary);
    expect(before.legs.find((leg) => leg.id === pair.inflow.id)?.date).toBe(dayAfterAnniversary);

    const expectedUpdatedAt = pair.inflow.updatedAt;
    expectDateRefused(await edit(pair.inflow.id, { ...body, date: dayAfterAnniversary, expectedUpdatedAt }).expect(400));
    expect(await snapshot()).toEqual(before);

    await edit(pair.inflow.id, { ...body, date: anniversary, expectedUpdatedAt }).expect(200);
    const repaired = await snapshot();
    expectLegs(repaired, pair, anniversary, body);
    expect(repaired.accounts).toEqual(before.accounts);
  });
});
