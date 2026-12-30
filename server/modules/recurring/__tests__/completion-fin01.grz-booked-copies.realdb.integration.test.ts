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
const dueDate = "2026-03-12";
const couponAmount = { amount: "85.00", currency: "ZMW" };
const ordinaryAmount = { amount: "12.00", currency: "ZMW" };
const couponNotes = `Coupon Payment for Synthetic ${secret}. Gross: 100.00, WHT: 15.00`;
const ordinaryName = "Ordinary household credit";
const ordinaryNotes = "Household annotation. Gross: 100.00, WHT: 15.00";
const rulesPath = "/api/recurring";
const ledgerPath = "/api/transactions";

function signed(test: request.Test, role: "owner" | "member") {
  const actor = actors.get(role)!;
  return test.set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

async function ledgerRow(id: string) {
  const rows = await db.select().from(transactions)
    .where(and(eq(transactions.householdId, a), eq(transactions.id, id)));
  expect(rows).toHaveLength(1);
  return rows[0];
}

function scheduledRows(ruleId: string) {
  return db.select().from(transactions).where(and(
    eq(transactions.householdId, a), eq(transactions.recurringTransactionId, ruleId), eq(transactions.source, "recurring"),
  ));
}

async function peerPosting(id: string, amount: typeof couponAmount) {
  const detail = await signed(request(app).get(`${ledgerPath}/${id}`), "member").expect(200);
  const list = await signed(request(app).get(ledgerPath).query({
    accountId: ids.sharedAccount, startDate: dueDate, endDate: dueDate, limit: 100,
  }), "member").expect(200);
  expect(detail.body.success).toBe(true);
  expect(list.body.success).toBe(true);
  const rows = list.body.data.filter((row: { id: string }) => row.id === id);
  expect(rows).toHaveLength(1);
  for (const row of [detail.body.data, rows[0]]) {
    expect(row).toMatchObject({ id, date: dueDate, accountId: ids.sharedAccount, amount,
      source: "recurring", type: "income", isPrivate: false });
  }
  return { detail: detail.body.data, listed: rows[0], responseText: `${detail.text}\n${list.text}` };
}

async function unlinkOccurrence(ruleId: string, occurrenceId: string) {
  const links = await db.select().from(recurringTransactionLinks).where(and(
    eq(recurringTransactionLinks.recurringTransactionId, ruleId), eq(recurringTransactionLinks.transactionId, occurrenceId),
  ));
  expect(links).toEqual([expect.objectContaining({ matchMethod: "auto", actualDate: dueDate, actualAmount: couponAmount.amount })]);
  const response = await signed(request(app).delete(`${rulesPath}/${ruleId}/link/${links[0].id}`), "owner").expect(200);
  expect(response.body).toMatchObject({ success: true, data: { message: "Unlinked successfully" } });
  expect(await db.select().from(recurringTransactionLinks).where(eq(recurringTransactionLinks.id, links[0].id))).toEqual([]);
}

describe("FIN-01 already-booked recurring copies of shared GRZ coupon cash", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await reset();
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${dueDate}T12:00:00Z`));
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

  it.each([
    { condition: "while linked to the rule", unlink: false },
    { condition: "after the owner unlinks the occurrence", unlink: true },
  ])("protects copied custody text on a visible booked posting $condition", async ({ unlink }) => {
    expect(await householdToday(db, a)).toBe(dueDate);
    const cashId = await postSharedCoupon();
    const custodyPath = `/api/accounts/${ids.privateAccount}`;
    const sharedCustody = await signed(request(app).get(custodyPath), "member").expect(200);
    expect(sharedCustody.body.data).toMatchObject({ id: ids.privateAccount, isPrivate: false });
    const cash = await ledgerRow(cashId);
    expect(cash).toMatchObject({ accountId: ids.sharedAccount, date: couponDate, type: "income",
      amount: couponAmount.amount, currency: couponAmount.currency, notes: couponNotes, isPrivate: false });
    expect(cash.name.toLowerCase()).toContain(secret.toLowerCase());

    const created = await signed(request(app).post(`${rulesPath}/transaction/${cashId}`), "owner")
      .send({ frequency: "monthly", reminderEmail: false, reminderPush: false, reminderInApp: false }).expect(200);
    expect(created.body).toMatchObject({ success: true, data: { isDuplicate: false, transaction: { id: cashId },
      recurringRule: { id: expect.any(String), accountId: ids.sharedAccount, nextDueDate: dueDate,
        name: cash.name, notes: couponNotes } } });
    const ruleId = created.body.data.recurringRule.id as string;
    const rulePath = `${rulesPath}/${ruleId}`;
    // The existing-transaction route leaves the denomination unverified until the owner confirms it.
    const rule = await signed(request(app).get(rulePath), "owner").expect(200);
    const expectedDefinition = rule.body.data.definitionToken;
    expect(expectedDefinition).toMatch(/^[a-f0-9]{64}$/);
    const confirmed = await signed(request(app).put(rulePath), "owner")
      .send({ confirmDenomination: true, expectedDefinition, amount: couponAmount }).expect(200);
    expect(confirmed.body.data).toMatchObject({ id: ruleId, amount: couponAmount, nextDueDate: dueDate,
      name: cash.name, notes: couponNotes });

    const ordinary = await signed(request(app).post(rulesPath), "owner").send({
      accountId: ids.sharedAccount, name: ordinaryName, notes: ordinaryNotes, type: "income", frequency: "monthly",
      amount: ordinaryAmount, nextDueDate: dueDate, reminderEmail: false, reminderPush: false, reminderInApp: false,
    }).expect(201);
    expect(ordinary.body.data).toMatchObject({ id: expect.any(String), amount: ordinaryAmount, nextDueDate: dueDate });
    const ordinaryId = ordinary.body.data.id as string;
    expect(await scheduledRows(ruleId)).toEqual([]);
    expect(await scheduledRows(ordinaryId)).toEqual([]);

    expect(await recurringService.processRecurring(a)).toMatchObject({ processed: 2, created: 2, errors: [] });
    const bookedRows = await scheduledRows(ruleId);
    const ordinaryRows = await scheduledRows(ordinaryId);
    const bookedText = { name: cash.name, notes: `[Auto] ${couponNotes}` };
    const ordinaryText = { name: ordinaryName, notes: `[Auto] ${ordinaryNotes}` };
    for (const { rows, text, money } of [
      { rows: bookedRows, text: bookedText, money: couponAmount },
      { rows: ordinaryRows, text: ordinaryText, money: ordinaryAmount },
    ]) {
      expect(rows).toEqual([expect.objectContaining({ ...text, accountId: ids.sharedAccount, date: dueDate,
        source: "recurring", type: "income", amount: money.amount, currency: money.currency,
        postedBalanceDelta: money.amount, isPrivate: false })]);
      const shared = await peerPosting(rows[0].id, money);
      expect(shared.detail).toMatchObject(text);
      expect(shared.listed).toMatchObject(text);
    }
    const [booked] = bookedRows;
    const [ordinaryBooked] = ordinaryRows;
    expect(booked.id).not.toBe(cashId);
    const originalCash = await ledgerRow(cashId);
    const destinationBalance = () => db.select({ balance: accounts.balance }).from(accounts)
      .where(and(eq(accounts.householdId, a), eq(accounts.id, ids.sharedAccount)));
    const balance = await destinationBalance();
    expect(balance).toHaveLength(1);

    await privatizeCustody();
    await signed(request(app).get(custodyPath), "member").expect(404);
    const privateCustody = await signed(request(app).get(custodyPath), "owner").expect(200);
    expect(privateCustody.body.data).toMatchObject({ id: ids.privateAccount, isPrivate: true });
    expect(await ledgerRow(booked.id)).toEqual(booked);
    if (unlink) await unlinkOccurrence(ruleId, booked.id);
    const stillBooked = await ledgerRow(booked.id);
    expect(stillBooked).toEqual(unlink ? {
      ...booked, recurringTransactionId: null, isRecurring: false, updatedAt: expect.any(Date),
    } : booked);

    const protectedCash = await peerPosting(booked.id, couponAmount);
    for (const privateText of [secret, couponNotes]) {
      expect.soft(protectedCash.responseText.toLowerCase()).not.toContain(privateText.toLowerCase());
    }
    for (const row of [protectedCash.detail, protectedCash.listed]) {
      const text = JSON.stringify(row).toLowerCase();
      expect.soft(text).not.toContain("gross:");
      expect.soft(text).not.toContain("wht:");
    }
    const ordinaryCash = await peerPosting(ordinaryBooked.id, ordinaryAmount);
    expect(ordinaryCash.detail).toMatchObject(ordinaryText);
    expect(ordinaryCash.listed).toMatchObject(ordinaryText);
    expect(await ledgerRow(booked.id)).toEqual(stillBooked);
    expect(await ledgerRow(ordinaryBooked.id)).toEqual(ordinaryBooked);
    expect(await ledgerRow(cashId)).toEqual(originalCash);
    expect(await destinationBalance()).toEqual(balance);
  }, 30_000);
});
