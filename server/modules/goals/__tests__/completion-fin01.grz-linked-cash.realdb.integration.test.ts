import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, goalActivityLog, goalContributions, goals, grzBondPayments,
  recurringTransactionHistory, recurringTransactionLinks, recurringTransactions,
  transactionCreateOwnerIntents, transactionGoalLinks, transactions,
} from "@shared/schema";
import { db } from "../../../db";
import { calendarClock, householdToday } from "../../../services/householdCalendarToday";
import { recurringService } from "../../../services/recurring/RecurringService";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import {
  cleanCoupon, postSharedCoupon, privatizeCustody, secret,
} from "../../transactions/__tests__/completion-fin01.grz-linked-cash.fixture";

const goalId = randomUUID();
const goalPath = `/api/goals/${goalId}`;
const couponAmount = { amount: "85.00", currency: "ZMW" };
const manualAmount = { amount: "23.00", currency: "ZMW" };
const manualNotes = "Shared manual cash annotation. Gross: 27.00, WHT: 4.00";
const custodyMarker = secret.toLowerCase();

function signed(test: request.Test, role: "owner" | "member") {
  const actor = actors.get(role)!;
  return test.set({ Cookie: actor.cookie, "X-Capital-Subject": actor.id, "X-Capital-Household": a });
}

async function link(transactionId: string, amount: typeof couponAmount, role: "owner" | "member") {
  const response = await signed(request(app).post(`${goalPath}/transactions`), role)
    .send({ transactionId, linkType: "contribution" }).expect(201);
  expect(response.body.data.link).toMatchObject({ transactionId, linkType: "contribution", amount, sourceAmount: amount });
}

async function clean() {
  try {
    // The goal's link, contribution and activity rows cascade from this fixture ID.
    await db.delete(goals).where(eq(goals.id, goalId));
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
  } finally {
    await cleanCoupon();
  }
}

async function persisted(cashId: string, otherCashId: string, paymentId: string, relatedAuditIds: string[] = []) {
  const sourceIds = [cashId, otherCashId];
  return {
    cash: await db.select().from(transactions).where(inArray(transactions.id, sourceIds)).orderBy(transactions.id),
    cashAccounts: await db.select({ id: accounts.id, balance: accounts.balance, isPrivate: accounts.isPrivate }).from(accounts)
      .where(inArray(accounts.id, [ids.privateAccount, ids.sharedAccount])).orderBy(accounts.id),
    payment: await db.select().from(grzBondPayments).where(eq(grzBondPayments.id, paymentId)),
    origin: await db.select().from(transactionCreateOwnerIntents).where(eq(transactionCreateOwnerIntents.transactionId, cashId)),
    audit: await db.select().from(auditLogs)
      .where(inArray(auditLogs.entityId, [...sourceIds, goalId, paymentId, ...relatedAuditIds])).orderBy(auditLogs.id),
    goal: await db.select().from(goals).where(eq(goals.id, goalId)),
    links: await db.select().from(transactionGoalLinks).where(eq(transactionGoalLinks.goalId, goalId)).orderBy(transactionGoalLinks.id),
    contributions: await db.select().from(goalContributions).where(eq(goalContributions.goalId, goalId)).orderBy(goalContributions.id),
    activity: await db.select().from(goalActivityLog).where(eq(goalActivityLog.goalId, goalId)).orderBy(goalActivityLog.id),
  };
}

describe("FIN-01 shared GRZ coupon cash linked to a goal with private custody", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await clean();
    await reset();
    await db.insert(goals).values({
      id: goalId, householdId: a, name: "Synthetic coupon cash goal", type: "save_up", goalType: "other",
      targetAmount: "1000.00", currentAmount: "0.00", currency: "ZMW",
    });
  });
  afterAll(async () => {
    try {
      await clean();
    } finally {
      await stop();
    }
  });

  it.each(["before", "after"] as const)("protects peer reads when the coupon was first linked %s privatization", async timing => {
    const cashId = await postSharedCoupon();
    const [payment] = await db.select().from(grzBondPayments).where(eq(grzBondPayments.incomeTransactionId, cashId));
    expect(payment).toMatchObject({
      paymentType: "coupon", status: "paid", actualPaymentDate: "2026-02-12",
      grossAmount: "100.00", withholdingTax: "15.00", netAmount: "85.00", incomeTransactionId: cashId,
    });
    const manual = await signed(request(app).post("/api/transactions"), "owner").send({
      accountId: ids.sharedAccount, date: payment.actualPaymentDate, type: "income", name: "Synthetic manual credit",
      notes: manualNotes, amount: manualAmount, isPrivate: false, ownerUserId: null, idempotencyKey: randomUUID(),
    }).expect(201);
    const manualId = manual.body.data.id as string;
    await link(manualId, manualAmount, "owner");
    if (timing === "before") await link(cashId, couponAmount, "owner");
    await privatizeCustody();
    if (timing === "after") await link(cashId, couponAmount, "member");

    const before = await persisted(cashId, manualId, payment.id);
    const cash = before.cash.find(row => row.id === cashId);
    const manualCash = before.cash.find(row => row.id === manualId);
    expect(cash).toMatchObject({ amount: "85.00", currency: "ZMW", accountId: ids.sharedAccount, type: "income", isPrivate: false });
    expect(cash?.name.toLowerCase()).toContain(custodyMarker);
    expect(cash?.notes?.toLowerCase()).toContain(custodyMarker);
    expect(cash?.notes).toMatch(/Gross: 100\.00, WHT: 15\.00/i);
    expect(manualCash?.notes).toBe(manualNotes);
    expect(before.cashAccounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ids.privateAccount, isPrivate: true }),
      expect.objectContaining({ id: ids.sharedAccount, isPrivate: false }),
    ]));
    expect(before.origin).toMatchObject([{ operation: "grz_coupon", actorUserId: actors.get("owner")!.id }]);
    expect(before.audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "CREATE", entityId: cashId, details: expect.objectContaining({
        grzCoupon: expect.objectContaining({ paymentId: payment.id, bondId: payment.bondId, netAmount: "85.00", currency: "ZMW" }),
      }) }),
    ]));
    expect(before.goal).toMatchObject([{ currentAmount: "108.00" }]);

    const endpoints = ["transactions", "contributions", "activity"] as const;
    const [linked, contributions, activity] = await Promise.all(endpoints.map(async endpoint => {
      const response = await signed(request(app).get(`${goalPath}/${endpoint}`), "member").expect(200);
      expect.soft(response.body.success, endpoint).toBe(true);
      const wire = response.text.toLowerCase();
      expect.soft(wire, endpoint).not.toContain(custodyMarker);
      expect.soft(wire, endpoint).not.toMatch(/gross:\s*100(?:\.00)?\b|wht:\s*15(?:\.00)?\b|"(?:grossamount|withholdingtax)"/);
      for (const heldId of [payment.id, payment.bondId, ids.privateAccount]) {
        expect.soft(wire, endpoint).not.toContain(heldId);
      }
      return response.body.data;
    }));

    for (const [id, amount] of [[cashId, couponAmount], [manualId, manualAmount]] as const) {
      const isManual = id === manualId;
      expect.soft(linked, "transactions").toEqual(expect.arrayContaining([expect.objectContaining({
        transactionId: id, linkType: "contribution", amount, sourceAmount: amount,
        transaction: expect.objectContaining({ id, accountId: ids.sharedAccount, ...(isManual && { notes: manualNotes }) }),
      })]));
      expect.soft(contributions, "contributions").toEqual(expect.arrayContaining([expect.objectContaining({
        transactionId: id, amount: amount.amount, ...(isManual && { notes: manualNotes }),
      })]));
      expect.soft(activity, "activity").toEqual(expect.arrayContaining([expect.objectContaining({
        activityType: "transaction_linked", amount: amount.amount,
        metadata: expect.objectContaining({ transactionId: id, linkType: "contribution",
          ...(isManual && { transactionName: manualCash?.name }) }),
      })]));
    }
    expect(await persisted(cashId, manualId, payment.id)).toEqual(before);
  });

  it("keeps a scheduled coupon's old text out of peer goal mirrors after both ledger fields are edited", async () => {
    const dueDate = "2026-03-12";
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${dueDate}T12:00:00Z`));
    try {
      expect(await householdToday(db, a)).toBe(dueDate);
      const custodyPath = `/api/accounts/${ids.privateAccount}`;
      const cashId = await postSharedCoupon();
      const sharedCustody = await signed(request(app).get(custodyPath), "member").expect(200);
      expect(sharedCustody.body.data).toMatchObject({ id: ids.privateAccount, isPrivate: false });
      const [payment] = await db.select().from(grzBondPayments).where(eq(grzBondPayments.incomeTransactionId, cashId));
      expect(payment).toMatchObject({ paymentType: "coupon", status: "paid", netAmount: "85.00" });

      const cash = await signed(request(app).get(`/api/transactions/${cashId}`), "owner").expect(200);
      const { name, notes } = cash.body.data;
      expect(name.toLowerCase()).toContain(custodyMarker);
      expect(notes.toLowerCase()).toContain(custodyMarker);
      const created = await signed(request(app).post(`/api/recurring/transaction/${cashId}`), "owner")
        .send({ frequency: "monthly", reminderEmail: false, reminderPush: false, reminderInApp: false }).expect(200);
      expect(created.body).toMatchObject({ success: true, data: { isDuplicate: false, transaction: { id: cashId },
        recurringRule: { id: expect.any(String), name, notes, nextDueDate: dueDate } } });
      const ruleId = created.body.data.recurringRule.id as string;
      const rulePath = `/api/recurring/${ruleId}`;
      const rule = await signed(request(app).get(rulePath), "owner").expect(200);
      const expectedDefinition = rule.body.data.definitionToken;
      expect(expectedDefinition).toMatch(/^[a-f0-9]{64}$/);
      const confirmed = await signed(request(app).put(rulePath), "owner")
        .send({ confirmDenomination: true, expectedDefinition, amount: couponAmount }).expect(200);
      expect(confirmed.body.data).toMatchObject({ id: ruleId, name, notes, amount: couponAmount, nextDueDate: dueDate });

      expect(await recurringService.processRecurring(a)).toMatchObject({ processed: 1, created: 1, errors: [] });
      const booked = await db.select().from(transactions).where(and(
        eq(transactions.householdId, a), eq(transactions.recurringTransactionId, ruleId), eq(transactions.source, "recurring"),
      ));
      const originalText = { name, notes: `[Auto] ${notes}` };
      expect(booked).toEqual([expect.objectContaining({ ...originalText, accountId: ids.sharedAccount, date: dueDate,
        isPrivate: false, type: "income", amount: couponAmount.amount, currency: couponAmount.currency })]);
      const [{ id: bookedId }] = booked;
      expect(bookedId).not.toBe(cashId);
      const ledgerPath = `/api/transactions/${bookedId}`;
      const posting = { id: bookedId, accountId: ids.sharedAccount, date: dueDate, source: "recurring",
        type: "income", isPrivate: false, amount: couponAmount };
      const originalLedger = await signed(request(app).get(ledgerPath), "member").expect(200);
      expect(originalLedger.body.data).toMatchObject({ ...posting, ...originalText, updatedAt: expect.any(String) });
      await link(bookedId, couponAmount, "owner");

      async function state() {
        return {
          ...await persisted(cashId, bookedId, payment.id, [ruleId, ids.privateAccount, ids.sharedAccount]),
          rule: await db.select().from(recurringTransactions).where(eq(recurringTransactions.id, ruleId)),
          recurringLinks: await db.select().from(recurringTransactionLinks)
            .where(eq(recurringTransactionLinks.recurringTransactionId, ruleId)).orderBy(recurringTransactionLinks.id),
          history: await db.select().from(recurringTransactionHistory)
            .where(eq(recurringTransactionHistory.recurringTransactionId, ruleId)).orderBy(recurringTransactionHistory.id),
        };
      }

      const contribution = { transactionId: bookedId, amount: couponAmount.amount };
      const linkedActivity = { activityType: "transaction_linked", amount: couponAmount.amount,
        metadata: { transactionId: bookedId, linkType: "contribution" } };
      const mirrored = await state();
      expect(mirrored.goal).toMatchObject([{ currentAmount: couponAmount.amount }]);
      expect(mirrored.contributions).toMatchObject([{ ...contribution, notes: originalText.notes }]);
      expect(mirrored.activity).toEqual(expect.arrayContaining([expect.objectContaining({ ...linkedActivity,
        metadata: { ...linkedActivity.metadata, transactionName: originalText.name } })]));
      expect(mirrored.audit).toEqual(expect.arrayContaining([expect.objectContaining({
        entityType: "transaction", entityId: bookedId, action: "CREATE", userId: null,
        details: expect.objectContaining({ reason: "recurring_materialization", recurringTransactionId: ruleId,
          occurrenceDate: dueDate, copiedFromCash: [cashId] }),
      })]));

      // Use text with no words in common with the original posting or its rule.
      const editedText = { name: "Weekend Reimbursement", notes: "Approved by treasurer." };
      const edited = await signed(request(app).put(ledgerPath), "owner")
        .send({ ...editedText, expectedUpdatedAt: originalLedger.body.data.updatedAt }).expect(200);
      expect(edited.body.data).toMatchObject({ ...posting, ...editedText });
      const afterEdit = await state();
      expect(afterEdit.cash.find(row => row.id === bookedId)).toMatchObject({ ...editedText, recurringTransactionId: ruleId });
      expect(afterEdit.audit).toEqual(expect.arrayContaining([expect.objectContaining({
        entityType: "transaction", entityId: bookedId, action: "UPDATE", userId: actors.get("owner")!.id,
        details: expect.objectContaining({ changes: expect.objectContaining({
          name: { before: originalText.name, after: editedText.name },
          notes: { before: originalText.notes, after: editedText.notes },
        }) }),
      })]));
      expect(afterEdit.contributions).toEqual(mirrored.contributions);
      expect(afterEdit.activity).toEqual(mirrored.activity);
      expect(afterEdit.rule).toMatchObject([{ id: ruleId, name, notes }]);
      expect(afterEdit.recurringLinks).toEqual(mirrored.recurringLinks);
      expect(afterEdit.history).toEqual(mirrored.history);

      await privatizeCustody();
      const beforeReads = await state();
      expect(beforeReads.cashAccounts).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ids.privateAccount, isPrivate: true }),
        expect.objectContaining({ id: ids.sharedAccount, isPrivate: false }),
      ]));
      expect(beforeReads.contributions).toEqual(mirrored.contributions);
      expect(beforeReads.activity).toEqual(mirrored.activity);
      await signed(request(app).get(custodyPath), "member").expect(404);
      const peerLedger = await signed(request(app).get(ledgerPath), "member").expect(200);
      expect(peerLedger.body.data).toMatchObject({ ...posting, ...editedText });

      const [contributions, activity] = await Promise.all([
        signed(request(app).get(`${goalPath}/contributions`), "member").expect(200),
        signed(request(app).get(`${goalPath}/activity`), "member").expect(200),
      ]);
      expect(contributions.body).toMatchObject({ success: true, data: [contribution] });
      expect(activity.body).toMatchObject({ success: true, data: expect.arrayContaining([expect.objectContaining({
        ...linkedActivity, metadata: expect.objectContaining(linkedActivity.metadata),
      })]) });
      expect.soft(contributions.text.toLowerCase(), "peer contribution notes").not.toContain(custodyMarker);
      expect.soft(activity.text.toLowerCase(), "peer activity name").not.toContain(custodyMarker);
      expect(await state()).toEqual(beforeReads);
    } finally {
      clock.mockRestore();
    }
  }, 30_000);
});
