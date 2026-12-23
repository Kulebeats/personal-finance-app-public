import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, dataImports, goalContributions, goals, householdFxRateOverrides, households,
  outboxEvents, pendingReceipts, recurringTransactions, transactionCreateOwnerIntents, transactionGoalLinks,
  transactionSplits, transactions,
} from "@shared/schema";
import { ORDINARY_CREATE_PREWRITE_VALIDATION } from "@shared/ordinary-transaction-create";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../__tests__/signed-household-fixture";
import { db } from "../../db";
import { calendarClock } from "../../services/householdCalendarToday";

const leapDayInLusaka = "2028-02-29T21:30:00Z";
const clampedAnniversary = "2029-02-28";
const dayAfterAnniversary = "2029-03-01";
let fixture: SignedHousehold;
let accountId: string;

function post(path: string, body: object) {
  return request(fixture.app).post(path).set(fixture.headers).send(body);
}

function put(path: string, body: object) {
  return request(fixture.app).put(path).set(fixture.headers).send(body);
}

function money(amount: string) {
  return { amount, currency: "ZMW" };
}

function posting(date: string) {
  return { accountId, date, idempotencyKey: randomUUID(), name: "Synthetic VAL-04 posting",
    type: "expense", amount: money("10.00") };
}

async function state() {
  const { householdId, userId } = fixture;
  return {
    account: await db.select().from(accounts).where(eq(accounts.id, accountId)),
    postings: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    splits: await db.select({ split: transactionSplits }).from(transactionSplits)
      .innerJoin(transactions, eq(transactionSplits.transactionId, transactions.id))
      .where(eq(transactions.householdId, householdId)).orderBy(transactionSplits.id),
    ownerIntents: await db.select().from(transactionCreateOwnerIntents)
      .where(eq(transactionCreateOwnerIntents.householdId, householdId)).orderBy(transactionCreateOwnerIntents.transactionId),
    goals: await db.select().from(goals).where(eq(goals.householdId, householdId)).orderBy(goals.id),
    rules: await db.select().from(recurringTransactions)
      .where(eq(recurringTransactions.householdId, householdId)).orderBy(recurringTransactions.id),
    imports: await db.select().from(dataImports).where(eq(dataImports.householdId, householdId)).orderBy(dataImports.id),
    audits: await db.select().from(auditLogs).where(eq(auditLogs.userId, userId)).orderBy(auditLogs.id),
    events: await db.select({ id: outboxEvents.id, payload: outboxEvents.payload })
      .from(outboxEvents).where(eq(outboxEvents.householdId, householdId)).orderBy(outboxEvents.id),
  };
}

function expectField(response: request.Response, field: string) {
  expect(response.body.error).toMatchObject({
    code: "VALIDATION_ERROR", fields: expect.arrayContaining([expect.objectContaining({ field })]),
  });
}

describe("VAL-04 household calendar validation at signed write endpoints", () => {
  beforeAll(async () => {
    fixture = await createSignedHousehold("val04-write-dates", "ZMW");
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, fixture.householdId));
  }, 30_000);

  beforeEach(async () => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(leapDayInLusaka));
    accountId = await insertAccount(fixture);
  });

  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { if (fixture) await fixture.cleanup(undefined, true); });

  it("rejects the day after the clamped anniversary and admits it after household midnight", async () => {
    const body = posting(dayAfterAnniversary);
    const before = await state();
    const refused = await post("/api/transactions", body).expect(400);
    expectField(refused, "date");
    expect(refused.body.error.details).toEqual({
      outcome: ORDINARY_CREATE_PREWRITE_VALIDATION, idempotencyKey: body.idempotencyKey,
    });
    expect(await state()).toEqual(before);

    // March 1 in Lusaka, but still Feb 29 in UTC.
    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-02-29T22:30:00Z"));
    const created = await post("/api/transactions", body).expect(201);
    expect(created.body.data.date).toBe(dayAfterAnniversary);

    vi.mocked(calendarClock.now).mockReturnValue(new Date(leapDayInLusaka));
    const replay = await post("/api/transactions", body).expect(200);
    expect(replay.body).toMatchObject({ isDuplicate: true, data: { id: created.body.data.id, date: dayAfterAnniversary } });
    expect((await state()).postings.filter(row => row.accountId === accountId)).toHaveLength(1);
  });

  it("validates the parent of split creates and edits and preserves stale-write precedence", async () => {
    const body = { ...posting(dayAfterAnniversary), splits: [{ amount: money("6.00") }, { amount: money("4.00") }] };
    const before = await state();
    expectField(await post("/api/transactions", body).expect(400), "date");
    expect(await state()).toEqual(before);
    const created = await post("/api/transactions", { ...body, date: clampedAnniversary }).expect(201);
    const { id, updatedAt } = created.body.data as { id: string; updatedAt: string };
    expect(created.body.data.date).toBe(clampedAnniversary);
    const path = "/api/transactions/" + id;
    const patch = { date: dayAfterAnniversary, splits: [{ amount: money("7.00") }, { amount: money("3.00") }] };
    const posted = await state();
    expectField(await put(path, { ...patch, updatedAt }).expect(400), "date");
    expect(await state()).toEqual(posted);

    // A legacy out-of-range date can be echoed on a metadata save.
    await db.update(transactions).set({ date: dayAfterAnniversary }).where(eq(transactions.id, id));
    const edited = await put(path, { date: dayAfterAnniversary, notes: "Metadata only", updatedAt }).expect(200);
    expect(edited.body.data.date).toBe(dayAfterAnniversary);
    const afterEdit = await state();
    await put(path, { ...patch, date: "2029-03-02", updatedAt }).expect(409);
    expect(await state()).toEqual(afterEdit);
    await put(path, { ...patch, date: clampedAnniversary, updatedAt: edited.body.data.updatedAt }).expect(200);
    const corrected = await state();
    expect(corrected.postings.find(row => row.id === id)?.date).toBe(clampedAnniversary);
    expect(corrected.splits.filter(({ split }) => split.transactionId === id).map(({ split }) => split.amount).sort())
      .toEqual(["3.00", "7.00"]);
  });

  it("rejects a linked ordinary edit outside the horizon before dated FX", async () => {
    const sourceDate = "2026-10-15";
    accountId = await insertAccount(fixture, { currency: "USD" });
    await db.insert(householdFxRateOverrides).values({
      householdId: fixture.householdId, actorUserId: fixture.userId, fromCurrency: "USD", toCurrency: "ZMW",
      effectiveDate: sourceDate, validThrough: sourceDate, rate: "20",
    });
    const source = await post("/api/transactions", {
      ...posting(sourceDate), type: "income", amount: { amount: "10.00", currency: "USD" },
    }).expect(201);
    const goal = await post("/api/goals", {
      name: "Synthetic linked VAL-04 goal", goalType: "other", type: "save_up", targetAmount: money("1000.00"),
      startDate: sourceDate, targetDate: clampedAnniversary,
    }).expect(201);
    const { id, updatedAt } = source.body.data as { id: string; updatedAt: string };
    const goalId: string = goal.body.data.id;
    await post("/api/goals/" + goalId + "/transactions", { transactionId: id, linkType: "contribution" }).expect(201);

    const snapshot = async () => ({
      ...await state(),
      links: await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.goalId, goalId)),
      contributions: await db.select().from(goalContributions).where(eq(goalContributions.goalId, goalId)),
    });
    const before = await snapshot();
    expect(before.links).toEqual([expect.objectContaining({ transactionId: id, amount: "200.00", sourceCurrency: "USD" })]);
    const path = "/api/transactions/" + id;
    const update = { date: dayAfterAnniversary, updatedAt, amount: { amount: "12.00", currency: "USD" } };

    expectField(await put(path, update).expect(400), "date");
    expect(await snapshot()).toEqual(before);

    // The same day comes within the horizon at Lusaka midnight and now reaches the FX refusal.
    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-02-29T22:30:00Z"));
    const missingRate = await put(path, update).expect(422);
    expect(missingRate.body.error).toMatchObject({
      code: "MISSING_FX_RATE", details: { from: "USD", to: "ZMW", date: dayAfterAnniversary },
    });
    expect(await snapshot()).toEqual(before);

    await put(path, { ...update, date: sourceDate }).expect(200);
    const after = await snapshot();
    expect(after.account[0].balance).toBe("112.00");
    expect(after.contributions).toEqual([expect.objectContaining({ transactionId: id, amount: "240.00", date: sourceDate })]);
  });

  it("makes the same refusal before creating a recurring posting or its rule", async () => {
    const body = { ...posting(dayAfterAnniversary), recurring: { frequency: "monthly" } };
    const before = await state();
    expectField(await post("/api/recurring/transaction", body).expect(400), "date");
    expect(await state()).toEqual(before);
    const corrected = await post("/api/recurring/transaction", { ...body, date: clampedAnniversary }).expect(201);
    expect(corrected.body.data.transaction.date).toBe(clampedAnniversary);
    expect((await state()).rules.find(rule => rule.id === corrected.body.data.recurringRule.id)?.startDate).toBe(clampedAnniversary);
  });

  it("does not let process materialize a future rule or limit the rule's schedule", async () => {
    await post("/api/recurring", {
      accountId, amount: money("10.00"), name: "Synthetic future schedule", type: "expense",
      frequency: "monthly", nextDueDate: dayAfterAnniversary,
    }).expect(201);
    const before = await state();
    expectField(await post("/api/recurring/process", { asOfDate: dayAfterAnniversary }).expect(400), "asOfDate");
    expect(await state()).toEqual(before);
  });

  it("rejects a too-distant receipt conversion without consuming the receipt", async () => {
    const [receipt] = await db.insert(pendingReceipts).values({
      householdId: fixture.householdId, uploadedBy: fixture.userId, filename: randomUUID() + ".png",
      originalFilename: "synthetic.png", mimeType: "image/png", size: 1024,
      storagePath: "uploads/receipts/synthetic/" + randomUUID() + ".png",
    }).returning();
    const path = "/api/receipts/" + receipt.id + "/create-transaction";
    const body = { accountId, amount: "10.00", name: "Synthetic VAL-04 receipt", date: dayAfterAnniversary };
    const before = await state();
    expectField(await post(path, body).expect(400), "date");
    expect(await state()).toEqual(before);
    const [after] = await db.select().from(pendingReceipts).where(eq(pendingReceipts.id, receipt.id));
    expect(after).toEqual(receipt);
    await post(path, { ...body, date: clampedAnniversary }).expect(201);
  });

  it.each(["prioritize_coppercoin", "prioritize_csv"])("rejects a mixed global import using %s before posting", async strategy => {
    const body = {
      batchId: randomUUID(), targetAccountId: accountId, strategy,
      mapping: { date: "Date", amount: "Amount", merchant: "Merchant" }, categoryMapping: {}, dateFormat: "auto",
      rows: [{ Date: clampedAnniversary, Amount: "10.00", Merchant: "First synthetic row" },
        { Date: dayAfterAnniversary, Amount: "20.00", Merchant: "Second synthetic row" }],
    };
    const before = await state();
    expectField(await post("/api/import/execute", body).expect(400), "rows.1.date");
    expect(await state()).toEqual(before);
    const corrected = { ...body, rows: [body.rows[0], { ...body.rows[1], Date: clampedAnniversary }] };
    expect((await post("/api/import/execute", corrected).expect(200)).body).toMatchObject({ imported: 2 });
    vi.mocked(calendarClock.now).mockReturnValue(new Date("2027-02-27T10:00:00Z"));
    expect((await post("/api/import/execute", corrected).expect(200)).body).toMatchObject({ replayed: true });
  });

  it("rejects a mixed account import before posting any row and preserves history-only replay", async () => {
    const path = "/api/accounts/" + accountId + "/transactions/import";
    const body = { adjustBalance: false, transactions: [
      { date: clampedAnniversary, merchant: "First synthetic row", amount: "10.00" },
      { date: dayAfterAnniversary, merchant: "Second synthetic row", amount: "20.00" },
    ] };
    const before = await state();
    expectField(await post(path, body).expect(400), "transactions.1.date");
    expect(await state()).toEqual(before);
    const corrected = { ...body, transactions: [body.transactions[0], { ...body.transactions[1], date: clampedAnniversary }] };
    expect((await post(path, corrected).expect(200)).body.data.imported).toBe(2);
    vi.mocked(calendarClock.now).mockReturnValue(new Date("2027-02-27T10:00:00Z"));
    expect((await post(path, corrected).expect(200)).body.data).toMatchObject({ imported: 0, skipped: 2 });
    const after = await state();
    expect(after.account[0].balance).toBe("100.00");
    expect(after.postings.filter(row => row.accountId === accountId).map(row => row.date))
      .toEqual([clampedAnniversary, clampedAnniversary]);
  });

  it("checks a fresh account statement's dates before duplicate review or an accepted skip", async () => {
    // Create the visible candidate when its date is within the horizon.
    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-02-29T22:30:00Z"));
    const candidate = await post("/api/transactions", posting(dayAfterAnniversary)).expect(201);
    const candidateId: string = candidate.body.data.id;
    const path = "/api/accounts/" + accountId + "/transactions/import";
    const body = { adjustBalance: true, transactions: [
      { date: clampedAnniversary, merchant: "New synthetic row", amount: "7.00" },
      { date: dayAfterAnniversary, merchant: "Possible duplicate", amount: "-10.00" },
    ] };
    const review = await post(path, body).expect(409);
    expect(review.body.error).toMatchObject({
      code: "IMPORT_REVIEW_REQUIRED", details: { possibleDuplicates: [{ row: 2, matchesTransactionId: candidateId }] },
    });
    const withSkip = { ...body, possibleDuplicateDecisions: [{ row: 2, matchesTransactionId: candidateId, decision: "skip" }] };
    const before = await state();

    vi.mocked(calendarClock.now).mockReturnValue(new Date(leapDayInLusaka));
    expectField(await post(path, body).expect(400), "transactions.1.date");
    expectField(await post(path, withSkip).expect(400), "transactions.1.date");
    expect(await state()).toEqual(before);

    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-02-29T22:30:00Z"));
    const accepted = await post(path, withSkip).expect(200);
    expect(accepted.body.data).toMatchObject({ imported: 1, reviewSkipped: 1 });
    const after = await state();
    expect(after.account[0].balance).toBe("97.00");
    expect(after.postings.filter(row => row.accountId === accountId)).toHaveLength(2);
    expect(after.imports).toHaveLength(before.imports.length + 1);
  });

  it.each(["save_up", "investment"])("requires a strictly future date when creating or rescheduling a %s goal", async type => {
    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-02-29T22:30:00Z"));
    const body = { name: "Synthetic VAL-04 goal", goalType: "other", type, targetAmount: money("1000.00"),
      startDate: "2028-02-01", targetDate: "2028-03-01" };
    const before = await state();
    expectField(await post("/api/goals", body).expect(400), "targetDate");
    expect(await state()).toEqual(before);
    const created = await post("/api/goals", { ...body, targetDate: "2028-03-02" }).expect(201);
    const id: string = created.body.data.id;
    const path = "/api/goals/" + id;
    const posted = await state();
    expectField(await put(path, { targetDate: "2028-03-01" }).expect(400), "targetDate");
    expect(await state()).toEqual(posted);

    vi.mocked(calendarClock.now).mockReturnValue(new Date("2028-03-05T10:00:00Z"));
    await put(path, { name: "Rename overdue goal", targetDate: "2028-03-02" }).expect(200);
    const edited = await state();
    expect(edited.goals.find(goal => goal.id === id)).toMatchObject({ name: "Rename overdue goal", targetDate: "2028-03-02" });
    await put(path, { targetDate: null }).expect(200);
    expect((await state()).goals.find(goal => goal.id === id)?.targetDate).toBeNull();
    await put(path, { targetDate: "2040-12-31" }).expect(200);
    expect((await state()).goals.find(goal => goal.id === id)?.targetDate).toBe("2040-12-31");
  });
});
