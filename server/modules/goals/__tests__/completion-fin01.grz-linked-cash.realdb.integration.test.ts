import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  accounts, auditLogs, goalActivityLog, goalContributions, goals, grzBondPayments,
  transactionCreateOwnerIntents, transactionGoalLinks, transactions,
} from "@shared/schema";
import { db } from "../../../db";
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
  } finally {
    await cleanCoupon();
  }
}

async function persisted(cashId: string, manualId: string, paymentId: string) {
  const sourceIds = [cashId, manualId];
  return {
    cash: await db.select().from(transactions).where(inArray(transactions.id, sourceIds)).orderBy(transactions.id),
    cashAccounts: await db.select({ id: accounts.id, balance: accounts.balance, isPrivate: accounts.isPrivate }).from(accounts)
      .where(inArray(accounts.id, [ids.privateAccount, ids.sharedAccount])).orderBy(accounts.id),
    payment: await db.select().from(grzBondPayments).where(eq(grzBondPayments.id, paymentId)),
    origin: await db.select().from(transactionCreateOwnerIntents).where(eq(transactionCreateOwnerIntents.transactionId, cashId)),
    audit: await db.select().from(auditLogs)
      .where(inArray(auditLogs.entityId, [...sourceIds, goalId, paymentId])).orderBy(auditLogs.id),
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
});
