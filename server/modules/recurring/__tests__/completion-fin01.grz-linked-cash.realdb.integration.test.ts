import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { auditLogs, recurringTransactions, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { publishRecurringNotice } from "../../../services/notification/recurring-notice";
import { AIAnalyticsService } from "../../ai/ai.analytics.service";
import { sanitizeRecurringData } from "../../ai/ai.sanitizer";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { cleanCoupon, postSharedCoupon, privatizeCustody, secret } from "../../transactions/__tests__/completion-fin01.grz-linked-cash.fixture";

const couponAmount = { amount: "85.00", currency: "ZMW" };
const couponTerms = "Gross: 100.00, WHT: 15.00";
const rulesPath = "/api/recurring";
type Viewer = "owner" | "member";

function signed(method: "get" | "post", path: string, viewer: Viewer = "member") {
  const actor = actors.get(viewer)!;
  return request(app)[method](path).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

const fromCash = (id: string, viewer?: Viewer) => signed("post", `${rulesPath}/transaction/${id}`, viewer)
  .send({ frequency: "monthly" });

function expectNoCustodyText(text: string, surface: string) {
  for (const marker of [secret, "Gross:", "WHT:"]) {
    expect.soft(text.toLowerCase(), `${surface} exposes ${marker}`).not.toContain(marker.toLowerCase());
  }
}

function expectSafeResponse(response: request.Response, surface: string) {
  expect.soft([200, 403, 404], `${surface} status`).toContain(response.status);
  expectNoCustodyText(response.text, surface);
}

function expectCouponResult(response: request.Response, id: string, isDuplicate: boolean) {
  expect.soft(response.body.data).toMatchObject({
    isDuplicate,
    transaction: { id, accountId: ids.sharedAccount, amount: couponAmount, type: "income", source: "manual" },
    recurringRule: { accountId: ids.sharedAccount, amount: { amount: couponAmount.amount }, frequency: "monthly" },
  });
}

async function expectVisibleCoupon(id: string) {
  const response = await signed("get", `/api/transactions/${id}`).expect(200);
  expect.soft(response.body.data).toMatchObject({
    id, accountId: ids.sharedAccount, amount: couponAmount, type: "income", source: "manual",
  });
  expectNoCustodyText(response.text, "cash detail after custody change");
}

async function expectSafeRuleReads(ruleId: string) {
  const list = await signed("get", rulesPath).expect(200);
  expectNoCustodyText(list.text, "recurring list");
  for (const suffix of ["", "/history", "/transactions"]) {
    const path = `${rulesPath}/${ruleId}${suffix}`;
    const response = await signed("get", path);
    expectSafeResponse(response, path);
    if (suffix === "" && response.status === 200) {
      expect.soft(response.body.data).toMatchObject({ id: ruleId, accountId: ids.sharedAccount,
        amount: { amount: couponAmount.amount } });
    }
  }
}

const rows = async (query: string, id: string) => (await pool.query(query, [id])).rows;

async function financialProof(id: string) {
  return {
    // Linking may change the recurrence pointer and update timestamp, never the booked posting.
    posting: await rows(`select (to_jsonb(t) - array['is_recurring', 'recurring_transaction_id', 'updated_at'])::text as proof
      from transactions t where t.id=$1`, id),
    receipt: await rows("select * from grz_bond_payments where income_transaction_id=$1", id),
    destination: await rows("select * from accounts where id=$1", ids.sharedAccount),
    audit: await rows("select * from audit_logs where entity_type='transaction' and entity_id=$1 order by id", id),
  };
}

const householdRuleIds = () => db.select({ id: recurringTransactions.id }).from(recurringTransactions)
  .where(eq(recurringTransactions.householdId, a));

async function recurrence(id: string) {
  const householdRules = "select id from recurring_transactions where household_id=$1";
  return {
    source: await rows("select recurring_transaction_id, is_recurring, updated_at from transactions where id=$1", id),
    rules: await rows("select * from recurring_transactions where household_id=$1 order by id", a),
    links: await rows("select * from recurring_transaction_links where transaction_id=$1 order by id", id),
    history: await rows(`select * from recurring_transaction_history where recurring_transaction_id in (${householdRules}) order by id`, a),
    audit: await rows(`select * from audit_logs where entity_type='recurring_rule' and entity_id in (${householdRules}) order by id`, a),
  };
}

async function bookedCoupon() {
  const id = await postSharedCoupon();
  const [cash] = await db.select().from(transactions).where(eq(transactions.id, id));
  expect(cash).toMatchObject({ accountId: ids.sharedAccount,
    notes: expect.stringContaining(couponTerms), isPrivate: false });
  expect(cash.name.toLowerCase()).toContain(secret.toLowerCase());
  return id;
}

describe("FIN-01 recurring reads from shared cash with private GRZ custody", () => {
  beforeAll(start, 30_000);
  beforeEach(reset);
  afterEach(async () => {
    try {
      await db.delete(auditLogs).where(and(eq(auditLogs.entityType, "recurring_rule"), inArray(auditLogs.entityId, householdRuleIds())));
      await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
    } finally {
      await cleanCoupon();
    }
  });
  afterAll(stop);

  it("protects a formerly shared rule and its history on peer reads and duplicate creation", async () => {
    const id = await bookedCoupon();
    const financial = await financialProof(id);
    const created = await fromCash(id, "owner").expect(200);
    expectCouponResult(created, id, false);
    const ruleId = created.body.data.recurringRule.id as string;

    const shared = await signed("get", `${rulesPath}/${ruleId}`).expect(200);
    expect(shared.body.data).toMatchObject({ id: ruleId, accountId: ids.sharedAccount });
    const sharedHistory = await signed("get", `${rulesPath}/${ruleId}/history`).expect(200);
    expect(sharedHistory.body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "created", recurringTransactionId: ruleId }),
      expect.objectContaining({ action: "linked", linkedTransactionId: id }),
    ]));
    const sharedLinks = await signed("get", `${rulesPath}/${ruleId}/transactions`).expect(200);
    expect(sharedLinks.body.data).toEqual([expect.objectContaining({ transactionId: id, actualAmount: couponAmount })]);

    const manualName = "Ordinary shared garden upkeep";
    const nextDate = shared.body.data.nextDueDate as string;
    const unrelated = await signed("post", rulesPath, "owner").send({
      name: manualName, type: "expense", frequency: "monthly", accountId: ids.sharedAccount,
      amount: { amount: "12.00", currency: "ZMW" }, nextDueDate: nextDate,
    }).expect(201);
    const manualId = unrelated.body.data.id as string;
    const analytics = new AIAnalyticsService();
    const userId = actors.get("member")!.id;
    const upcoming = () => analytics.getUpcomingRecurring({ userId, householdId: a, currency: "ZMW",
      actor: { userId, householdId: a, role: "member" } }, 30);
    const upcomingBefore = await upcoming();
    expect(upcomingBefore).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId, nextDate }),
      expect.objectContaining({ ruleId: manualId, description: manualName, nextDate }),
    ]));
    const sanitizedBefore = sanitizeRecurringData(upcomingBefore);
    const manualDisplay = { description: manualName, amount: "12.00", currency: "ZMW", nextDate };
    expect(sanitizedBefore.recurring).toHaveLength(2);
    expect(sanitizedBefore.recurring).toContainEqual(expect.objectContaining(manualDisplay));

    // Read-only message construction for this recipient and due date.
    const noticeRef = { householdId: a, recurringId: ruleId, dueDate: nextDate };
    const noticeBefore = await publishRecurringNotice(userId, noticeRef, false);
    expect(noticeBefore).toMatchObject({
      content: { accountId: ids.sharedAccount, amount: couponAmount.amount, currency: couponAmount.currency, nextDueDate: nextDate },
      message: { title: expect.stringMatching(/\S/), body: expect.stringMatching(/\S/),
        metadata: { recurringId: ruleId, dueDate: nextDate } },
      notification: null,
    });

    const before = await recurrence(id);
    const sharedDuplicate = await fromCash(id).expect(200);
    expectCouponResult(sharedDuplicate, id, true);
    expect(sharedDuplicate.body.data.recurringRule.id).toBe(ruleId);

    await privatizeCustody();
    await expectVisibleCoupon(id);
    const duplicate = await fromCash(id);
    expectSafeResponse(duplicate, "peer duplicate after custody change");
    if (duplicate.status === 200) {
      expectCouponResult(duplicate, id, true);
      expect.soft(duplicate.body.data.recurringRule.id).toBe(ruleId);
    }
    await expectSafeRuleReads(ruleId);
    const upcomingAfter = await upcoming();
    expectNoCustodyText(JSON.stringify(upcomingAfter), "local upcoming-recurring result");
    expect.soft(upcomingAfter.find(rule => rule.ruleId === manualId)).toEqual(upcomingBefore.find(rule => rule.ruleId === manualId));
    const sanitizedAfter = sanitizeRecurringData(upcomingAfter);
    expectNoCustodyText(JSON.stringify(sanitizedAfter), "sanitized upcoming-recurring display");
    expect.soft(sanitizedAfter.recurring).toContainEqual(expect.objectContaining(manualDisplay));
    const noticeAfter = await publishRecurringNotice(userId, noticeRef, false);
    expectNoCustodyText(JSON.stringify(noticeAfter), "recurring notice preview");
    if (noticeAfter) expect.soft(noticeAfter.notification).toBeNull();
    expect(await recurrence(id)).toEqual(before);
    expect(await financialProof(id)).toEqual(financial);
  });

  it("protects a first request made after custody goes private and its replay", async () => {
    const id = await bookedCoupon();
    await privatizeCustody();
    await expectVisibleCoupon(id);
    const financial = await financialProof(id);
    const before = await recurrence(id);
    expect(before.rules).toEqual([]);
    const created = await fromCash(id);
    const afterCreate = await recurrence(id);
    const replay = await fromCash(id);
    expectSafeResponse(created, "first request after custody change");
    expectSafeResponse(replay, "replay after custody change");
    if (created.status === 200) {
      expectCouponResult(created, id, false);
      const ruleId = created.body.data.recurringRule.id as string;
      expect(afterCreate.rules).toEqual([expect.objectContaining({ id: ruleId })]);
      expect(afterCreate.links).toEqual([expect.objectContaining({ transaction_id: id, recurring_transaction_id: ruleId })]);
      const memberId = actors.get("member")!.id;
      expect.soft(afterCreate.history).toContainEqual(expect.objectContaining({
        action: "created", recurring_transaction_id: ruleId, performed_by: memberId,
      }));
      expect.soft(afterCreate.audit).toContainEqual(expect.objectContaining({
        action: "CREATE", entity_id: ruleId, user_id: memberId,
      }));
      expectNoCustodyText(JSON.stringify(afterCreate.rules), "persisted rule after private-source creation");
      expectNoCustodyText(JSON.stringify(afterCreate.history), "persisted history after private-source creation");
      expectNoCustodyText(JSON.stringify(afterCreate.audit), "persisted audit after private-source creation");
      if (replay.status === 200) {
        expectCouponResult(replay, id, true);
        expect.soft(replay.body.data.recurringRule.id).toBe(ruleId);
      }
      await expectSafeRuleReads(ruleId);
    } else {
      expect(afterCreate).toEqual(before);
      expect(replay.status).not.toBe(200);
    }
    expect(await recurrence(id)).toEqual(afterCreate);
    expect(await financialProof(id)).toEqual(financial);
  });

  it("preserves ordinary manually entered notes that happen to look like coupon text", async () => {
    const notes = `Ordinary household annotation ${secret}. ${couponTerms}`;
    const cash = await signed("post", "/api/transactions", "owner").send({
      accountId: ids.sharedAccount, amount: { amount: "24.00", currency: "ZMW" },
      date: "2025-02-12", type: "income", name: "Manual household credit", notes,
      isPrivate: false, ownerUserId: null, idempotencyKey: randomUUID(),
    }).expect(201);
    const id = cash.body.data.id as string;
    const created = await fromCash(id).expect(200);
    expect(created.body.data).toMatchObject({ isDuplicate: false, transaction: { id, notes }, recurringRule: { notes } });
    const ruleId = created.body.data.recurringRule.id as string;
    const replay = await fromCash(id).expect(200);
    expect(replay.body.data).toMatchObject({ isDuplicate: true, transaction: { id, notes }, recurringRule: { id: ruleId, notes } });
    const detail = await signed("get", `${rulesPath}/${ruleId}`).expect(200);
    expect(detail.body.data.notes).toBe(notes);
    const history = await signed("get", `${rulesPath}/${ruleId}/history`).expect(200);
    expect(history.body.data).toContainEqual(expect.objectContaining({ action: "created", newState: expect.objectContaining({ notes }) }));
  });
});
