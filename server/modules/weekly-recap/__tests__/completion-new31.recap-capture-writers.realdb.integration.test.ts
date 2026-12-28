import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, categories, categoryGroups, householdMembers, households, netWorthSnapshots, notificationDeliveries, providerFxQuotes, securityAuditLogs,
  transactions, transactionSplits, userDisplaySettings, userNotificationPreferences, users, weeklyRecapPeriodCaptures,
} from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { patchWeeklyRecapSettings } from "../../../repositories/UserDisplayPreferences";
import { sendEmail } from "../../../services/emailService";
import * as visibility from "../../reports/reportExportVisibility";
import * as captureWriter from "../recap-period-capture.writer";
import * as schedule from "../recap-schedule";
import { processWeeklyRecapEmails, sendWeeklyRecapEmail } from "../weekly-recap.email.service";

vi.mock("../../../services/emailService", () => ({ sendEmail: vi.fn() }));

const householdId = randomUUID(), ownerId = randomUUID(), memberId = randomUUID(), accountId = randomUUID();
const password = "SyntheticRecapWriter123!";
const email = `new31-writer-${memberId}@example.invalid`;
const period = { periodStart: "2024-02-26", periodEnd: "2024-03-03" };
const monday = new Date("2024-03-04T12:00:00Z");
const tuesday = new Date("2024-03-05T12:00:00Z");
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;

const captures = () => db.select().from(weeklyRecapPeriodCaptures)
  .where(eq(weeklyRecapPeriodCaptures.recipientUserId, memberId));
const generate = (weekOf = period.periodStart) => request(app).post("/api/weekly-recap/generate")
  .set("Cookie", cookie).send({ weekOf });
const recap = (path = "") => request(app).get(`/api/weekly-recap${path}`).set("Cookie", cookie);

function expense(currency: string | null = "ZMW", date = period.periodStart, amount = "12.50", isPrivate = false) {
  return db.insert(transactions).values({
    id: randomUUID(), householdId, ownerUserId: ownerId, accountId, name: "Synthetic expense",
    date, amount, type: "expense", currency, isPrivate,
  }).returning({ id: transactions.id });
}

function onlyDeliverToFixtureRecipient() {
  const deliver = schedule.deliverWeeklyRecapOnce;
  vi.spyOn(schedule, "deliverWeeklyRecapOnce").mockImplementation((id, ...args) =>
    id === memberId ? deliver(id, ...args) : Promise.resolve("done"));
}

async function worthSnapshot() {
  const id = randomUUID(), captureId = randomUUID(), date = period.periodEnd, currency = "ZMW";
  await db.insert(netWorthSnapshots).values({
    id, householdId, date, currency, totalAssets: "100.00", totalLiabilities: "0.00", netWorth: "100.00",
    accountBalances: [{ accountId, balance: "100.00" }],
    provenance: {
      version: 1, captureId, householdId, date, currency, coverage: "complete", investmentsAbsent: true,
      investmentInventory: { holdings: 0, tbills: 0, pensions: 0, bonds: 0 }, omittedEligibleAccounts: 0,
      contributions: [{ accountId, kind: "asset", accountType: "checking", baseAmount: "100.00",
        sourceCurrency: currency, baseCurrency: currency, fx: "same_currency" }],
    },
  });
  return { id, captureId, date };
}

describe("NEW-31 recap capture writers", () => {
  beforeAll(async () => {
    await db.insert(households).values({ id: householdId, name: "Synthetic capture writers", currency: "ZMW",
      timeZone: "Africa/Lusaka", aiConsentGiven: true });
    const passwordHash = await hashPassword(password);
    await db.insert(users).values([ownerId, memberId].map(id => ({
      id, email: id === memberId ? email : `new31-owner-${id}@example.invalid`,
      username: `new31-${id}`, passwordHash, emailVerified: true,
    })));
    await db.insert(householdMembers).values([
      { householdId, userId: ownerId, role: "owner" },
      { householdId, userId: memberId, role: "member" },
    ]);
    await db.insert(accounts).values({
      id: accountId, householdId, ownerUserId: ownerId, type: "checking", name: "Synthetic source", currency: "ZMW",
    });
    await db.insert(userNotificationPreferences).values({ userId: memberId, notificationType: "weekly_recap", emailEnabled: true });
    await db.insert(userDisplaySettings).values({ userId: memberId, firstDayOfWeek: "Monday" });
    app = await getTestApp();
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  }, 30_000);

  beforeEach(async () => {
    await db.delete(weeklyRecapPeriodCaptures).where(eq(weeklyRecapPeriodCaptures.recipientUserId, memberId));
    await db.delete(notificationDeliveries).where(eq(notificationDeliveries.userId, memberId));
    await db.delete(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, householdId));
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.update(accounts).set({ isPrivate: false }).where(eq(accounts.id, accountId));
    await patchWeeklyRecapSettings(memberId, { dayOfWeek: 1, includeGoals: false, includeRecurring: false });
    vi.mocked(sendEmail).mockClear();
    vi.mocked(sendEmail).mockResolvedValue(true);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    const ids = [ownerId, memberId];
    await pool.query(`DELETE FROM "session" WHERE sess->>'userId' = ANY($1)`, [ids]);
    await db.delete(notificationDeliveries).where(eq(notificationDeliveries.userId, memberId));
    await db.delete(securityAuditLogs).where(inArray(securityAuditLogs.userId, ids));
    await db.delete(auditLogs).where(inArray(auditLogs.userId, ids));
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, householdId));
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(accounts).where(eq(accounts.id, accountId));
    await db.delete(households).where(eq(households.id, householdId));
    await db.delete(users).where(inArray(users.id, ids));
  }, 30_000);

  it("keeps GET, history, ongoing generation and the direct sender free of capture writes", async () => {
    const live = await recap().expect(200);
    await recap("/history").expect(200);
    await generate(live.body.data.weekStart).expect(200);
    expect(await sendWeeklyRecapEmail(memberId, householdId, email, period.periodStart, period.periodEnd)).toBe("sent");
    expect(await captures()).toEqual([]);
  });

  it("keeps one immutable capture for concurrent completed generation and later retries", async () => {
    const [posting] = await expense();
    const snapshot = await worthSnapshot();
    const generated = await Promise.all([generate(), generate()]);
    expect(generated.map(response => response.status)).toEqual([200, 200]);
    const first = await captures();
    expect(first).toMatchObject([{
      ...period, householdId, recipientUserId: memberId, version: 1, reportingCurrency: "ZMW",
      sections: {
        netWorth: { status: "available", facts: { currentMoney: { amount: "100.00", currency: "ZMW" }, asOf: snapshot.date },
          provenance: { sources: [{ snapshotId: snapshot.id, captureId: snapshot.captureId, accountIds: [accountId] }] } },
        spending: { status: "available", facts: { totalMoney: { amount: "12.50", currency: "ZMW" } },
          provenance: { sources: [{ transactionId: posting.id, accountId }] } },
      },
    }]);
    expect(generated.every(response => !JSON.stringify(response.body).includes(posting.id))).toBe(true);
    await db.update(transactions).set({ amount: "99.00" }).where(eq(transactions.id, posting.id));
    await patchWeeklyRecapSettings(memberId, { dayOfWeek: 2, includeGoals: true });
    await generate().expect(200);
    expect(await captures()).toEqual(first);
  });

  it("captures and emails booked parents across both weeks while omitting malformed current detail", async () => {
    const [currentIncomplete] = await expense("ZMW", period.periodStart, "100.00");
    const [currentReconciled] = await expense("ZMW", period.periodEnd, "25.00");
    const [priorIncomplete] = await expense("ZMW", "2024-02-19", "75.00");
    const [priorNegative] = await expense("ZMW", "2024-02-25", "-5.00");
    await expense("ZMW", "2024-02-18", "200.00");
    await expense("ZMW", "2024-03-04", "300.00");

    await db.insert(transactionSplits).values([
      { transactionId: currentIncomplete.id, amount: "40.00" },
      { transactionId: currentReconciled.id, amount: "10.00" },
      { transactionId: currentReconciled.id, amount: "15.00" },
      { transactionId: priorIncomplete.id, amount: "60.00" },
      { transactionId: priorNegative.id, amount: "-2.00" },
    ]);
    const sources = [currentIncomplete, currentReconciled, priorIncomplete, priorNegative]
      .map(({ id: transactionId }) => ({ transactionId, accountId }))
      .sort((left, right) => left.transactionId.localeCompare(right.transactionId));

    onlyDeliverToFixtureRecipient();
    await processWeeklyRecapEmails(monday);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledOnce();
    const html = vi.mocked(sendEmail).mock.calls[0][0].html;
    expect(html).toMatch(/Spending<\/div>\s*<div class="metric-value">ZMW\s+125\.00<\/div>/);
    expect(html).toContain("+78.6% vs last week");
    expect(html).not.toContain('<ul class="category-list">');
    expect(html).not.toContain("No spending this week");
    const scheduledCapture = await captures();
    expect(scheduledCapture).toMatchObject([{
      ...period, sections: { spending: {
        status: "available",
        facts: { totalMoney: { amount: "125.00", currency: "ZMW" }, previousMoney: { amount: "70.00", currency: "ZMW" } },
        provenance: { sources },
      } },
    }]);

    const refused = await generate().expect(422);
    expect(refused.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
    expect(refused.body).not.toHaveProperty("data");
    expect(await captures()).toEqual(scheduledCapture);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledOnce();
  });

  it("renders reconciled signed categories despite hidden and comparison-week malformed splits", async () => {
    const groupId = randomUUID(), groceryId = randomUUID(), transitId = randomUUID(), hiddenId = randomUUID();
    await db.insert(categoryGroups).values({ id: groupId, householdId, name: "Digest fixture", type: "expenses", displayOrder: 0 });
    await db.insert(categories).values([
      { id: groceryId, name: "Digest groceries" }, { id: transitId, name: "Digest transit" }, { id: hiddenId, name: "Hidden digest category" },
    ].map((row, displayOrder) => ({ ...row, householdId, groupId, displayOrder })));

    const [current] = await expense("zmw", period.periodStart, "100.00");
    const [negative] = await expense("ZMW", period.periodEnd, "-10.00");
    const [prior] = await expense("ZMW", "2024-02-19", "75.00");
    const [hidden] = await expense(null, period.periodStart, "900.00", true);
    await db.insert(transactionSplits).values([
      { transactionId: current.id, categoryId: groceryId, amount: "60.00" },
      { transactionId: current.id, categoryId: transitId, amount: "50.00" },
      { transactionId: current.id, categoryId: transitId, amount: "-10.00" },
      { transactionId: negative.id, categoryId: groceryId, amount: "-5.00" },
      { transactionId: negative.id, categoryId: transitId, amount: "-5.00" },
      { transactionId: prior.id, categoryId: hiddenId, amount: "60.00" },
      { transactionId: hidden.id, categoryId: hiddenId, amount: "999.00" },
    ]);
    onlyDeliverToFixtureRecipient();
    await processWeeklyRecapEmails(monday);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledOnce();
    const html = vi.mocked(sendEmail).mock.calls[0][0].html;
    expect(html).toMatch(/Spending<\/div>\s*<div class="metric-value">ZMW\s+90\.00<\/div>/);
    expect(html).toContain("+20.0% vs last week");
    expect(html).toMatch(/Digest groceries<\/span>\s*<span class="category-amount">ZMW\s+55\.00/);
    expect(html).toMatch(/Digest transit<\/span>\s*<span class="category-amount">ZMW\s+35\.00/);
    expect(html).not.toContain("Hidden digest category");
  });

  it.each([
    { currency: null, date: period.periodStart },
    { currency: "U1D", date: "2024-02-25" },
  ])("withholds scheduled mail if a visible parent has unproven booked currency ($date)", async ({ currency, date }) => {
    await expense("ZMW");
    await expense(currency, date);
    onlyDeliverToFixtureRecipient();
    await processWeeklyRecapEmails(monday);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    expect(await captures()).toMatchObject([{
      ...period, version: 1, sections: { spending: { status: "unavailable", reason: "FINANCIAL_DATA_UNAVAILABLE" } },
    }]);
  });

  it("captures missing dated FX as unavailable and never assumes a legacy currency", async () => {
    await expense("QZX");
    await generate().expect(422);
    expect(await captures()).toMatchObject([{
      ...period, sections: { spending: { status: "unavailable", reason: "MISSING_FX_RATE" } },
    }]);
    await db.delete(weeklyRecapPeriodCaptures).where(eq(weeklyRecapPeriodCaptures.recipientUserId, memberId));
    await expense(null);
    await generate().expect(422);
    expect(await captures()).toMatchObject([{
      ...period, sections: { spending: { status: "unavailable", reason: "FINANCIAL_DATA_UNAVAILABLE" } },
    }]);
  });

  it("reprojects when the account becomes private before the capture commits", async () => {
    const [posting] = await expense();
    const snapshot = await worthSnapshot();
    const actual = visibility.assertReportExportVisibility;
    const fence = vi.spyOn(visibility, "assertReportExportVisibility").mockImplementationOnce(async (...args) => {
      await db.update(accounts).set({ isPrivate: true }).where(eq(accounts.id, accountId));
      await actual(...args);
    });

    await generate().expect(200);
    // Two capture attempts and the signed response publication check.
    expect(fence).toHaveBeenCalledTimes(3);
    const stored = await captures();
    expect(stored).toMatchObject([{
      ...period, sections: {
        spending: { status: "available", facts: { totalMoney: { amount: "0.00", currency: "ZMW" } },
          provenance: { sources: [] } },
        netWorth: { status: "unavailable", reason: "FINANCIAL_DATA_UNAVAILABLE" },
      },
    }]);
    expect(JSON.stringify(stored)).not.toContain(posting.id);
    expect(JSON.stringify(stored)).not.toContain(snapshot.captureId);
  });

  it("records missing dated FX during the scheduled attempt without releasing an email", async () => {
    await expense("QZX");
    onlyDeliverToFixtureRecipient();
    await processWeeklyRecapEmails(monday);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    expect(await captures()).toMatchObject([{
      ...period, version: 1, sections: { spending: { status: "unavailable", reason: "MISSING_FX_RATE" } },
    }]);
  });

  it("saves the spending it emails when the rate arrives during the scheduled attempt", async () => {
    await expense("QZY", period.periodStart, "10.00");
    onlyDeliverToFixtureRecipient();
    const quoteId = randomUUID(), effectiveDate = period.periodStart;
    const save = captureWriter.captureRecapPeriod;
    vi.spyOn(captureWriter, "captureRecapPeriod").mockImplementationOnce(async (...args) => {
      const lacksSpending = await save(...args);
      expect(await captures()).toMatchObject([{ sections: { spending: { status: "unavailable", reason: "MISSING_FX_RATE" } } }]);
      await db.insert(providerFxQuotes).values({ id: quoteId, fromCurrency: "QZY", toCurrency: "ZMW", rate: "2.5",
        provider: "yahoo_finance", quotedAt: new Date(`${effectiveDate}T00:00:00Z`), effectiveDate, validThrough: effectiveDate });
      return lacksSpending;
    });
    try {
      await processWeeklyRecapEmails(monday);
      expect(vi.mocked(sendEmail)).toHaveBeenCalledOnce();
      expect(vi.mocked(sendEmail).mock.calls[0][0].html).toMatch(/Spending<\/div>\s*<div class="metric-value">ZMW\s+25\.00<\/div>/);
      expect(await captures()).toMatchObject([{ ...period, sections: { spending: {
        status: "available", facts: { totalMoney: { amount: "25.00", currency: "ZMW" } },
      } } }]);
    } finally {
      await db.delete(providerFxQuotes).where(eq(providerFxQuotes.id, quoteId));
    }
  });

  it("captures through the scheduled attempt and does not reopen a settled delivery after a day shift", async () => {
    await expense();
    onlyDeliverToFixtureRecipient();
    await processWeeklyRecapEmails(monday);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
    const first = await captures();
    expect(first).toMatchObject([{ ...period, version: 1, sections: { spending: { status: "available" } } }]);

    await patchWeeklyRecapSettings(memberId, { dayOfWeek: 2 });
    await processWeeklyRecapEmails(tuesday);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
    expect(await captures()).toEqual(first);
  });
});
