import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, auditLogs, outboxEvents, recurringTransactionLinks, recurringTransactions, transactions } from "@shared/schema";
import { db } from "../../../db";
import { calendarClock, householdToday } from "../../../services/householdCalendarToday";
import { recurringService } from "../../../services/recurring/RecurringService";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { cleanCoupon, postSharedCoupon, privatizeCustody, secret } from "../../transactions/__tests__/completion-fin01.grz-linked-cash.fixture";

const couponDate = "2026-02-12";
const marchDate = "2026-03-12";
const couponAmount = { amount: "85.00", currency: "ZMW" };
const couponNotes = `Coupon Payment for Synthetic ${secret}. Gross: 100.00, WHT: 15.00`;
const rulesPath = "/api/recurring";
const cashPath = "/api/transactions";
type Viewer = "owner" | "member";
type Description = { name: string; notes: string };

function signed(test: request.Test, viewer: Viewer) {
  const actor = actors.get(viewer)!;
  return test.set({ Cookie: actor.cookie, "X-Capital-Subject": actor.id, "X-Capital-Household": a });
}

async function createRuleFromCash(id: string, frequency: "monthly" | "weekly", text: Description, nextDueDate: string) {
  const response = await signed(request(app).post(`${rulesPath}/transaction/${id}`), "owner").send({
    frequency, reminderEmail: false, reminderPush: false, reminderInApp: false,
  }).expect(200);
  expect(response.body).toMatchObject({ success: true, data: {
    isDuplicate: false,
    transaction: { id, accountId: ids.sharedAccount, amount: couponAmount, ...text },
    recurringRule: { id: expect.any(String), accountId: ids.sharedAccount, frequency, nextDueDate, ...text },
  } });
  const ruleId = response.body.data.recurringRule.id as string;
  expect(response.body.data.transaction).toMatchObject({ isRecurring: true, recurringTransactionId: ruleId });
  return ruleId;
}

async function expectRuleText(ruleId: string, originId: string, text: Description, viewer: Viewer) {
  const detail = await signed(request(app).get(`${rulesPath}/${ruleId}`), viewer).expect(200);
  expect(detail.body.data).toMatchObject({ id: ruleId, accountId: ids.sharedAccount, ...text });
  const history = await signed(request(app).get(`${rulesPath}/${ruleId}/history`), viewer).expect(200);
  expect(history.body.data).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: "created", recurringTransactionId: ruleId, newState: expect.objectContaining(text) }),
    expect.objectContaining({ action: "linked", recurringTransactionId: ruleId, linkedTransactionId: originId }),
  ]));
}

function expectNoCustodyText(body: string, surface: string) {
  for (const marker of [secret, "Gross:", "WHT:"]) {
    expect.soft(body.toLowerCase(), `${surface} must protect ${marker}`).not.toContain(marker.toLowerCase());
  }
}

async function destinationLedger() {
  return {
    postings: await db.select().from(transactions).where(and(
      eq(transactions.householdId, a), eq(transactions.accountId, ids.sharedAccount),
    )).orderBy(transactions.id),
    account: await db.select({ balance: accounts.balance }).from(accounts).where(and(
      eq(accounts.householdId, a), eq(accounts.id, ids.sharedAccount),
    )),
  };
}

function postingCreateAudit(id: string) {
  return db.select().from(auditLogs).where(and(
    eq(auditLogs.entityType, "transaction"), eq(auditLogs.entityId, id), eq(auditLogs.action, "CREATE"),
  ));
}

describe("FIN-01 GRZ custody text in a successor recurring plan", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await reset();
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${marchDate}T12:00:00Z`));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await db.delete(auditLogs).where(eq(auditLogs.householdId, a));
      await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
      await db.delete(outboxEvents).where(eq(outboxEvents.householdId, a));
    } finally {
      await cleanCoupon();
    }
  });
  afterAll(stop);

  it("protects the copied rule and history after a shared March posting starts a successor plan", async () => {
    expect(await householdToday(db, a)).toBe(marchDate);
    const couponId = await postSharedCoupon();
    const custodyPath = `/api/accounts/${ids.privateAccount}`;
    const sharedCustody = await signed(request(app).get(custodyPath), "member").expect(200);
    expect(sharedCustody.body.data).toMatchObject({ id: ids.privateAccount, isPrivate: false });
    const coupon = await signed(request(app).get(`${cashPath}/${couponId}`), "member").expect(200);
    expect(coupon.body.data).toMatchObject({ id: couponId, accountId: ids.sharedAccount, date: couponDate,
      amount: couponAmount, type: "income", isPrivate: false, notes: couponNotes });
    const couponName = coupon.body.data.name as string;
    expect(couponName.toLowerCase()).toContain(secret.toLowerCase());
    const couponText = { name: couponName, notes: couponNotes };

    const firstId = await createRuleFromCash(couponId, "monthly", couponText, marchDate);
    const firstPath = `${rulesPath}/${firstId}`;
    const first = await signed(request(app).get(firstPath), "owner").expect(200);
    const expectedDefinition = first.body.data.definitionToken;
    expect(expectedDefinition).toMatch(/^[a-f0-9]{64}$/);
    const confirmed = await signed(request(app).put(firstPath), "owner")
      .send({ confirmDenomination: true, expectedDefinition, amount: couponAmount }).expect(200);
    expect(confirmed.body.data).toMatchObject({ id: firstId, amount: couponAmount, nextDueDate: marchDate });

    expect(await recurringService.processRecurring(a)).toMatchObject({ processed: 1, created: 1, errors: [] });
    const bookedLedger = await destinationLedger();
    const scheduled = bookedLedger.postings.filter(row => row.source === "recurring");
    const marchText = { name: couponName, notes: `[Auto] ${couponNotes}` };
    expect(scheduled).toEqual([expect.objectContaining({ ...marchText, date: marchDate, type: "income",
      amount: couponAmount.amount, currency: couponAmount.currency, postedBalanceDelta: couponAmount.amount,
      isPrivate: false, isRecurring: true, recurringTransactionId: firstId })]);
    const [march] = scheduled;
    expect(march.id).not.toBe(couponId);
    expect(bookedLedger.account).toHaveLength(1);
    const originalAudit = await postingCreateAudit(march.id);
    expect(originalAudit).toEqual([expect.objectContaining({ details: expect.objectContaining({
      reason: "recurring_materialization", recurringTransactionId: firstId, occurrenceDate: marchDate,
    }) })]);

    const marchLinks = () => db.select().from(recurringTransactionLinks)
      .where(eq(recurringTransactionLinks.transactionId, march.id));
    const links = await marchLinks();
    expect(links).toEqual([expect.objectContaining({ recurringTransactionId: firstId, matchMethod: "auto" })]);
    const unlinked = await signed(request(app).delete(`${firstPath}/link/${links[0].id}`), "owner").expect(200);
    expect(unlinked.body).toMatchObject({ success: true, data: { message: "Unlinked successfully" } });
    expect(await marchLinks()).toEqual([]);
    const detached = await destinationLedger();
    expect(detached).toEqual({ ...bookedLedger, postings: bookedLedger.postings.map(row => row.id === march.id ? {
      ...march, isRecurring: false, recurringTransactionId: null, updatedAt: expect.any(Date),
    } : row) });

    const secondId = await createRuleFromCash(march.id, "weekly", marchText, "2026-03-19");
    expect(secondId).not.toBe(firstId);
    expect(await marchLinks()).toEqual([expect.objectContaining({ recurringTransactionId: secondId, matchMethod: "manual" })]);
    const linkedLedger = await destinationLedger();
    expect(linkedLedger).toEqual({ ...bookedLedger, postings: bookedLedger.postings.map(row => row.id === march.id ? {
      ...march, recurringTransactionId: secondId, updatedAt: expect.any(Date),
    } : row) });

    await expectRuleText(firstId, couponId, couponText, "member");
    await expectRuleText(secondId, march.id, marchText, "member");
    const marchPath = `${cashPath}/${march.id}`;
    const sharedCash = { id: march.id, accountId: ids.sharedAccount, date: marchDate, amount: couponAmount,
      source: "recurring", type: "income", isPrivate: false };
    const peerBefore = await signed(request(app).get(marchPath), "member").expect(200);
    expect(peerBefore.body.data).toMatchObject({ ...sharedCash, ...marchText });

    await privatizeCustody();
    await signed(request(app).get(custodyPath), "member").expect(404);
    for (const id of [firstId, secondId]) {
      for (const suffix of ["", "/history"]) {
        const path = `${rulesPath}/${id}${suffix}`;
        const denied = await signed(request(app).get(path), "member");
        expect.soft(denied.status, path).toBe(404);
        expectNoCustodyText(denied.text, path);
      }
    }
    await expectRuleText(firstId, couponId, couponText, "owner");
    await expectRuleText(secondId, march.id, marchText, "owner");
    const peerAfter = await signed(request(app).get(marchPath), "member").expect(200);
    expect(peerAfter.body.data).toMatchObject(sharedCash);
    expectNoCustodyText(peerAfter.text, "March ledger detail");
    expect(await destinationLedger()).toEqual(linkedLedger);
    expect(await postingCreateAudit(march.id)).toEqual(originalAudit);
  }, 30_000);
});
