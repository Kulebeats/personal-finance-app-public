import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { householdMonthRange } from "@shared/household-calendar";
import {
  accounts, auditLogs, grzBondPayments, grzBonds, householdMembers, households, outboxEvents,
  recurringTransactionHistory, recurringTransactionLinks, recurringTransactions,
  transactionCreateOwnerIntents, transactions, users,
} from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { recurringService } from "../../../services/recurring/RecurringService";
import type { ConfirmPatternInput } from "../recurring.validation";

const timezone = "Africa/Lusaka";
// The detector keeps only the first 20 alphanumerics, including the GRZ coupon prefix.
const bondName = "Qelv-Orchard Keeper";
const bondMarker = "qelvorchard";
const couponAmount = { amount: "85.00", currency: "ZMW" };
const options = { minOccurrences: 2, lookbackMonths: 24, confidenceThreshold: 80 };
const recurringPath = "/api/recurring";
const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

let owner: SignedHousehold | undefined;
let peerId: string | undefined;
let bondId: string | undefined;
let fixture: Awaited<ReturnType<typeof bookCouponPair>>;

function yearOffset(date: string, years: number): string {
  return `${Number(date.slice(0, 4)) + years}${date.slice(4)}`;
}

async function bookCouponPair() {
  const household = owner = await createSignedHousehold("fin01-coupon-patterns", "ZMW");
  const { app, householdId } = household;
  await db.update(households).set({ timeZone: timezone }).where(eq(households.id, householdId));

  const memberId = peerId = randomUUID();
  const email = `fin01-pattern-peer-${memberId}@example.invalid`;
  const password = "SyntheticFin01PatternPeer123!";
  await db.insert(users).values({ id: memberId, email, username: `pattern-peer-${memberId}`,
    passwordHash: await hashPassword(password), emailVerified: true, timezone });
  await db.insert(householdMembers).values({ householdId, userId: memberId, role: "member" });
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  const cookies: unknown = login.get("Set-Cookie");
  if (!Array.isArray(cookies) || !cookies.length) throw new Error("Expected a signed peer fixture session");
  const memberHeaders = { Cookie: cookies.join("; "),
    "X-Capital-Subject": memberId, "X-Capital-Household": householdId };
  const signed = (method: "get" | "post" | "put" | "delete", path: string, signer: "owner" | "peer" = "peer") =>
    request(app)[method](path).set(signer === "owner" ? household.headers : memberHeaders);

  const custodyId = await insertAccount(household, { name: "Synthetic bond custody", type: "savings" });
  const cashId = await insertAccount(household, { name: "Synthetic shared checking" });
  // Both dates are already due throughout the current month, inside 24 months,
  // and a year apart with the same day of month, including in a leap year.
  const recent = householdMonthRange(new Date(), timezone, -3).from;
  const dates = [yearOffset(recent, -1), recent];
  const instrumentId = bondId = randomUUID();
  await db.insert(grzBonds).values({ id: instrumentId, householdId, accountId: custodyId, bondName,
    status: "active", tenorYears: 5, faceValue: "1000.00", purchasePrice: "950.00", couponRate: "0.1000",
    couponFrequency: 1, purchaseDate: yearOffset(dates[0], -1), firstCouponDate: dates[0], maturityDate: yearOffset(recent, 3) });

  const postingIds: string[] = [];
  for (const date of dates) {
    const paymentId = randomUUID();
    await db.insert(grzBondPayments).values({ id: paymentId, bondId: instrumentId, paymentDate: date,
      paymentType: "coupon", status: "scheduled", grossAmount: "100.00", withholdingTax: "15.00", netAmount: couponAmount.amount });
    const payment = await signed("post", `/api/grz/payments/${paymentId}/pay`, "owner")
      .send({ accountId: cashId, date }).expect(200);
    const postingId: unknown = payment.body.data?.incomeTransactionId;
    expect(payment.body).toMatchObject({ success: true, data: { id: paymentId, bondId: instrumentId,
      status: "paid", actualPaymentDate: date, netAmount: couponAmount } });
    if (typeof postingId !== "string" || !postingId) throw new Error("The paid coupon did not identify its cash posting");
    postingIds.push(postingId);

    const cash = await signed("get", `/api/transactions/${postingId}`).expect(200);
    expect(cash.body.data).toMatchObject({ id: postingId, accountId: cashId, date, type: "income", amount: couponAmount });
    expect(normalize(cash.body.data.name)).toContain(normalize(bondName));
  }
  const [checking] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, cashId));
  expect(checking.balance).toBe("270.00");
  return { signed, householdId, ownerId: household.userId, memberId, instrumentId, custodyId, cashId, dates, postingIds };
}

function detect() {
  return fixture.signed("post", `${recurringPath}/detect`).send(options).expect(200);
}

async function sharedPreview() {
  const response = await detect();
  const previews = response.body.data as ConfirmPatternInput[];
  const preview = previews.find(candidate => candidate.selection?.contributorIds.includes(fixture.postingIds[0]));
  if (!preview?.selection) throw new Error("Peer detection did not return a signed group for the booked coupons");

  expect(preview).toMatchObject({ type: "income", merchantId: null, estimatedAmount: couponAmount,
    frequency: "yearly", dayOfMonth: 1, occurrences: 2, sampleTransactionIds: fixture.postingIds,
    suggestedStartDate: fixture.dates[0], suggestedNextDueDate: yearOffset(fixture.dates[1], 1) });
  const { selection } = preview;
  expect(selection).toMatchObject({ version: 1, options, timezone, timezoneSource: "profile", contributorIds: fixture.postingIds,
    fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(fixture.dates.every(date => selection.startDate <= date && date <= selection.endDate)).toBe(true);
  expect(normalize(preview.name)).toContain(normalize(bondName));
  expect(normalize(selection.groupKey)).toContain(bondMarker);
  return preview;
}

function confirm(preview: ConfirmPatternInput) {
  return fixture.signed("post", `${recurringPath}/confirm`).send({ accountId: fixture.cashId, pattern: preview });
}

async function privatizeCustody() {
  const { signed, custodyId, cashId, postingIds, dates } = fixture;
  const update = await signed("put", `/api/accounts/${custodyId}`, "owner").send({ isPrivate: true }).expect(200);
  expect(update.body.data).toMatchObject({ id: custodyId, isPrivate: true, ownerUserId: fixture.ownerId });

  for (const [index, id] of postingIds.entries()) {
    const cash = await signed("get", `/api/transactions/${id}`).expect(200);
    expect(cash.body.data).toMatchObject({ id, accountId: cashId, date: dates[index], amount: couponAmount,
      type: "income", isPrivate: false, name: "GRZ coupon income", notes: null, originalName: null });
    expect(normalize(cash.text)).not.toContain(bondMarker);
  }
}

async function storedState() {
  const { householdId, instrumentId, postingIds, ownerId, memberId } = fixture;
  const ownedRules = eq(recurringTransactions.householdId, householdId);
  const ruleIds = db.select({ id: recurringTransactions.id }).from(recurringTransactions).where(ownedRules);
  return {
    accounts: await db.select().from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    postings: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    receipts: await db.select().from(grzBondPayments).where(eq(grzBondPayments.bondId, instrumentId)).orderBy(grzBondPayments.id),
    origins: await db.select().from(transactionCreateOwnerIntents).where(eq(transactionCreateOwnerIntents.householdId, householdId))
      .orderBy(transactionCreateOwnerIntents.transactionId),
    rules: await db.select().from(recurringTransactions).where(ownedRules).orderBy(recurringTransactions.id),
    links: await db.select().from(recurringTransactionLinks).where(or(inArray(recurringTransactionLinks.transactionId, postingIds),
      inArray(recurringTransactionLinks.recurringTransactionId, ruleIds))).orderBy(recurringTransactionLinks.id),
    history: await db.select().from(recurringTransactionHistory).where(inArray(recurringTransactionHistory.recurringTransactionId, ruleIds))
      .orderBy(recurringTransactionHistory.id),
    audit: await db.select().from(auditLogs).where(or(eq(auditLogs.householdId, householdId),
      inArray(auditLogs.userId, [ownerId, memberId]))).orderBy(auditLogs.id),
    outbox: await db.select().from(outboxEvents).where(eq(outboxEvents.householdId, householdId)).orderBy(outboxEvents.id),
  };
}

/** Book both due rules, then leave the audit as releases before the origin note wrote it. */
async function bookAsOlderRelease(dueDate: string) {
  const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${dueDate}T12:00:00Z`));
  try {
    expect(await recurringService.processRecurring(fixture.householdId)).toMatchObject({ processed: 2, created: 2, errors: [] });
  } finally {
    clock.mockRestore();
  }
  const stripped = await db.update(auditLogs).set({ details: sql`${auditLogs.details} - 'copiedFromCash'` })
    .where(and(eq(auditLogs.householdId, fixture.householdId), sql`${auditLogs.details} ? 'copiedFromCash'`)).returning({ id: auditLogs.id });
  expect(stripped).toHaveLength(2);
}

async function cleanup() {
  await owner?.cleanup(async () => {
    if (bondId) {
      await db.delete(grzBondPayments).where(eq(grzBondPayments.bondId, bondId));
      await db.delete(grzBonds).where(eq(grzBonds.id, bondId));
    }
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, owner!.householdId));
  });
  if (peerId) {
    await db.delete(auditLogs).where(eq(auditLogs.userId, peerId));
    await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [peerId]);
    await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1", [peerId]);
    await db.delete(users).where(eq(users.id, peerId));
  }
  owner = undefined;
  peerId = undefined;
  bondId = undefined;
}

describe("FIN-01 signed recurring patterns from GRZ coupon cash", () => {
  beforeEach(async () => { fixture = await bookCouponPair(); }, 30_000);
  afterEach(cleanup, 30_000);

  it("does not disclose private bond text on a peer rescan of shared cash", async () => {
    await sharedPreview();
    await privatizeCustody();

    const rescanned = await detect();
    expect(rescanned.body).toMatchObject({ success: true, data: expect.any(Array) });
    // The pattern may be withheld or generic. Inspect the whole envelope, including groupKey.
    expect(normalize(rescanned.text)).not.toContain(bondMarker);
  });

  it("rejects the previously signed peer selection after custody goes private without writing a rule or links", async () => {
    const preview = await sharedPreview();
    await privatizeCustody();
    const before = await storedState();
    expect(before).toMatchObject({ rules: [], history: [], links: [] });
    expect(before.postings).toHaveLength(2);
    for (const posting of before.postings) {
      expect(posting).toMatchObject({ isRecurring: false, recurringTransactionId: null });
    }

    const refused = await confirm(preview);
    expect.soft(refused.status).toBe(409);
    expect.soft(refused.body).toMatchObject({ success: false, error: { code: "CONFLICT" } });
    expect.soft(normalize(refused.text)).not.toContain(bondMarker);
    expect(await storedState()).toEqual(before);
  });

  it("confirms the authorized peer selection while shared and protects the saved rule and history after privatization", async () => {
    const preview = await sharedPreview();
    const created = await confirm(preview).expect(201);
    const ruleId = created.body.data.id as string;
    expect(created.body.data).toMatchObject({ accountId: fixture.cashId, amount: couponAmount,
      frequency: "yearly", name: preview.name, totalOccurrences: 2, lastOccurredDate: fixture.dates[1] });

    const detail = `${recurringPath}/${ruleId}`;
    const shared = await fixture.signed("get", detail).expect(200);
    expect(shared.body.data).toMatchObject({ id: ruleId, name: preview.name });
    const sharedHistory = await fixture.signed("get", `${detail}/history`).expect(200);
    expect(sharedHistory.body.data).toContainEqual(expect.objectContaining({ action: "created", newState: expect.objectContaining({ name: preview.name }) }));
    const links = await fixture.signed("get", `${detail}/transactions`).expect(200);
    expect(links.body.data).toHaveLength(fixture.postingIds.length);
    for (const [index, transactionId] of fixture.postingIds.entries()) {
      expect(links.body.data).toContainEqual(expect.objectContaining({ transactionId, actualDate: fixture.dates[index], actualAmount: couponAmount }));
    }

    await privatizeCustody();
    for (const path of [detail, `${detail}/history`]) {
      const response = await fixture.signed("get", path);
      expect.soft([200, 403, 404], path).toContain(response.status);
      expect.soft(normalize(response.text), path).not.toContain(bondMarker);
    }

    const holderRule = await fixture.signed("get", detail, "owner").expect(200);
    expect(holderRule.body.data).toMatchObject({ id: ruleId, name: preview.name });
    const holderHistory = await fixture.signed("get", `${detail}/history`, "owner").expect(200);
    expect(holderHistory.body.data).toContainEqual(expect.objectContaining({
      action: "created", newState: expect.objectContaining({ name: preview.name }),
    }));
  });

  it.each([
    { condition: "an income rule", type: "income", loseEditAudit: false, withheld: "Recurring income" },
    { condition: "a rule edited to an expense", type: "expense", loseEditAudit: false, withheld: "Recurring expense" },
    { condition: "a rule whose edit to an expense left no audit", type: "expense", loseEditAudit: true, withheld: "Recurring expense" },
  ])("withholds an older posting's copied text after deletion of $condition", async ({ type, loseEditAudit, withheld }) => {
    const { signed, householdId, cashId } = fixture;
    const ordinaryName = "Allotment share";
    const preview = await sharedPreview();
    const dueDate = preview.suggestedNextDueDate;
    const ruleId = (await confirm(preview).expect(201)).body.data.id as string;
    if (type === "expense") await signed("put", `${recurringPath}/${ruleId}`).send({ type }).expect(200);
    if (loseEditAudit) {
      const lost = await db.delete(auditLogs).where(and(eq(auditLogs.householdId, householdId), eq(auditLogs.entityId, ruleId),
        eq(auditLogs.action, "UPDATE"))).returning({ id: auditLogs.id });
      expect(lost).toHaveLength(1);
    }
    const ordinary = await signed("post", recurringPath).send({ accountId: cashId, name: ordinaryName, type: "income",
      frequency: "yearly", amount: { amount: "12.00", currency: "ZMW" }, nextDueDate: dueDate }).expect(201);

    await bookAsOlderRelease(dueDate);
    const booked = await db.select({ id: transactions.id, name: transactions.name }).from(transactions)
      .where(and(eq(transactions.householdId, householdId), eq(transactions.source, "recurring")));
    expect(booked.map(row => row.name).sort()).toEqual([ordinaryName, preview.name].sort());
    const copyId = booked.find(row => row.name === preview.name)!.id;
    const ordinaryId = booked.find(row => row.name === ordinaryName)!.id;
    for (const id of [ruleId, ordinary.body.data.id]) await signed("delete", `${recurringPath}/${id}`, "owner").expect(200);
    const beforePrivacy = await signed("get", `/api/transactions/${copyId}`).expect(200);
    expect(beforePrivacy.body.data).toMatchObject({ name: preview.name, type, recurringTransactionId: null });

    await privatizeCustody();

    const detail = await signed("get", `/api/transactions/${copyId}`).expect(200);
    const list = await signed("get", `/api/transactions?accountId=${cashId}&startDate=${dueDate}&endDate=${dueDate}`).expect(200);
    const listed = (list.body.data as { id: string }[]).filter(row => row.id === copyId);
    expect(listed).toHaveLength(1);
    for (const row of [detail.body.data, listed[0]]) {
      expect.soft(row).toMatchObject({ id: copyId, name: withheld, type, date: dueDate, amount: couponAmount });
    }
    expect.soft(normalize(detail.text + list.text)).not.toContain(bondMarker);
    // An ordinary rule never read the bond, so its posting keeps its name.
    const kept = await signed("get", `/api/transactions/${ordinaryId}`).expect(200);
    expect(kept.body.data).toMatchObject({ name: ordinaryName, type: "income" });
  }, 30_000);
});
