import { randomInt, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import {
  accounts, auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdMembers,
  householdPreferences, households, jobs, merchants, outboxEvents, transactions, users,
} from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";
import { SCHEDULED_JOB_SPECS } from "../../core/scheduling/jobCatalog";
import { SCHEDULED_RUN_PREFIX } from "../../core/scheduling/jobJournal";
import { periodIdentity, scheduledSlotAtOrBefore } from "../../core/scheduling/schedulePeriod";
import { db, pool } from "../../db";
import { budgetService } from "../../services/BudgetService";

const JOB_NAME = "budget.rollover";
const CRON_SECRET = "synthetic-new16-budget-rollover";
const PREFERENCES = "/api/settings/preferences";
const money = (amount: string) => ({ amount, currency: "ZMW" });

function journalFor(cron: string, at: Date) {
  const scheduledFor = scheduledSlotAtOrBefore(cron, at);
  const name = SCHEDULED_RUN_PREFIX + JOB_NAME;
  const key = periodIdentity(JOB_NAME, scheduledFor);
  const period = and(eq(jobs.name, name), eq(jobs.idempotencyKey, key));
  return {
    name, key, scheduledFor,
    read: () => db.select().from(jobs).where(period).orderBy(jobs.id),
    readStartedAt: (startedAt: Date) => db.select({ id: jobs.id }).from(jobs)
      .where(and(period, eq(jobs.startedAt, startedAt))),
  };
}

async function findVacantMonthEnds() {
  const spec = SCHEDULED_JOB_SPECS.find(({ name }) => name === JOB_NAME);
  if (!spec) throw new Error("Budget rollover is missing from the scheduler catalog");

  // Each UTC request reaches the next month in Lusaka. A distinct start
  // within the minute makes the journal readback specific to this fixture.
  const latestYear = new Date().getUTCFullYear() - 1;
  const startOffset = randomInt(60_000);
  for (let year = latestYear; year > latestYear - 25; year--) {
    const februaryAt = new Date(Date.UTC(year, 1, 0, 22, 30) + startOffset);
    const marchAt = new Date(Date.UTC(year, 2, 0, 22, 30) + startOffset);
    const february = journalFor(spec.cron, februaryAt);
    const march = journalFor(spec.cron, marchAt);
    const [februaryRows, marchRows] = await Promise.all([february.read(), march.read()]);
    if (februaryRows.length === 0 && marchRows.length === 0) {
      return { year, februaryAt, marchAt, february, march };
    }
  }
  throw new Error("No vacant historical January and February budget rollover slots");
}

async function postRollover(
  app: Awaited<ReturnType<typeof getTestApp>>,
  householdId: string,
  journal: ReturnType<typeof journalFor>,
  at: Date,
  ownedJournalIds: Set<string>,
) {
  const processBudgetRollover = budgetService.processBudgetRollover.bind(budgetService);
  const ownedCalls: Array<Date | undefined> = [];
  const worker = vi.spyOn(budgetService, "processBudgetRollover").mockImplementation(async (id, date) => {
    if (id !== householdId) return { created: 0, updated: 0, total: 0 };
    ownedCalls.push(date);
    return processBudgetRollover(id, date);
  });
  try {
    // Only the awaited cron request uses this clock. Signed requests keep
    // their real session clock and journal readback runs after restoration.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
    const response = await request(app).post("/api/cron/budget-rollover").set("x-cron-secret", CRON_SECRET).expect(200);
    return { response, ownedCalls, workerCalls: worker.mock.calls.length };
  } finally {
    vi.useRealTimers();
    worker.mockRestore();
    // Even a failed response may leave a row. Claim only the IDs created
    // for this scheduled period at the instant applied to this request.
    for (const row of await journal.readStartedAt(at)) ownedJournalIds.add(row.id);
  }
}

async function expectCompletedRun(
  { response }: Awaited<ReturnType<typeof postRollover>>,
  journal: ReturnType<typeof journalFor>,
  startedAt: Date,
  processed: number,
) {
  expect(response.body).toMatchObject({
    success: true,
    jobs: [{ name: JOB_NAME, status: "completed", summary: {
      processedHouseholds: processed, createdCount: processed, updatedCount: 0, failed: 0,
    } }],
  });
  const rows = await journal.read();
  expect(rows).toMatchObject([{
    name: journal.name, idempotencyKey: journal.key, runAt: journal.scheduledFor,
    payload: { scheduledFor: journal.scheduledFor.toISOString() },
    status: "completed", attempts: 1, startedAt, completedAt: expect.any(Date),
    lastError: null, result: response.body.jobs[0].summary,
  }]);
  return rows;
}

it("NEW-16 carries the signed owner's rollover through the mounted cron door once and stops after disable", async () => {
  const app = await getTestApp();
  const householdId = randomUUID(), accountId = randomUUID(), budgetId = randomUUID();
  const categoryId = randomUUID(), groupId = randomUUID();
  const ownerId = randomUUID(), memberId = randomUUID();
  const userIds = [ownerId, memberId];
  const password = "SyntheticNew16Mounted123!";
  const { year, februaryAt, marchAt, february, march } = await findVacantMonthEnds();
  const basis = new Date(Date.UTC(year, 0, 1, 8));
  const ownedJournalIds = new Set<string>();

  const readPreferences = () => db.select().from(householdPreferences)
    .where(eq(householdPreferences.householdId, householdId));
  const readFinancialState = async () => ({
    plan: await db.select().from(budgets).where(eq(budgets.id, budgetId)),
    account: await db.select().from(accounts).where(eq(accounts.id, accountId)),
    postings: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.date, transactions.id),
    periods: await db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, budgetId)).orderBy(budgetPeriods.startDate),
    periodAudits: await db.select().from(auditLogs).where(and(
      eq(auditLogs.householdId, householdId), eq(auditLogs.entityType, "budget_period"),
    )).orderBy(auditLogs.id),
  });

  vi.stubEnv("CRON_SECRET", CRON_SECRET);
  try {
    const passwordHash = await hashPassword(password);
    const emailFor = (id: string) => "new16-" + id + "@example.invalid";
    await db.transaction(async tx => {
      await tx.insert(households).values({
        id: householdId, name: "Synthetic NEW-16 mounted rollover", currency: "ZMW", timeZone: "Africa/Lusaka",
      });
      await tx.insert(users).values(userIds.map(id => ({
        id, email: emailFor(id), username: "new16-" + id, passwordHash, emailVerified: true,
      })));
      await tx.insert(householdMembers).values([
        { householdId, userId: ownerId, role: "owner" },
        { householdId, userId: memberId, role: "member" },
      ]);
      await tx.insert(householdPreferences).values({ householdId, autoRolloverBudget: false, rolloverPercentage: 100 });
      await tx.insert(categoryGroups).values({
        id: groupId, householdId, name: "NEW-16 mounted expenses", type: "expenses", budgetMode: "by_category", displayOrder: 0,
      });
      await tx.insert(categories).values({
        id: categoryId, householdId, groupId, name: "NEW-16 mounted groceries", includeInBudget: true, displayOrder: 0,
      });
      await tx.insert(budgets).values({
        id: budgetId, householdId, categoryId, name: "NEW-16 mounted monthly budget", amount: "1000.00",
        currency: "ZMW", period: "monthly", rolloverEnabled: true, createdAt: basis, updatedAt: basis,
        createdMonth: `${year}-01-01`, limitSinceMonth: `${year}-01-01`,
      });
      await tx.insert(accounts).values({
        id: accountId, householdId, name: "NEW-16 mounted checking", type: "checking", currency: "ZMW",
        initialBalance: "1000.00", balance: "1000.00", isAsset: true, isPrivate: false, ownerUserId: null,
      });
    });

    const signIn = async (userId: string) => {
      const login = await request(app).post("/api/auth/login").send({ email: emailFor(userId), password }).expect(200);
      return {
        Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
        "X-Capital-Subject": userId,
        "X-Capital-Household": householdId,
      };
    };
    const owner = await signIn(ownerId), member = await signIn(memberId);
    const getPreferences = (headers: typeof owner) => request(app).get(PREFERENCES).set(headers).expect(200);
    const putPreferences = (enabled: boolean) => request(app).put(PREFERENCES).set(owner)
      .send({ autoRolloverBudget: enabled }).expect(200);
    const expectProgress = async (month: number, spent: string, remaining: string) => {
      const result = await request(app).get("/api/budgets/progress").query({ year, month }).set(member).expect(200);
      expect(result.body.data).toContainEqual(expect.objectContaining({
        id: budgetId, amount: money("1000.00"), spent: money(spent), remaining: money(remaining),
      }));
    };

    const expenses = [
      { date: `${year}-01-09`, amount: "150.00", name: "Synthetic Mounted Groceries" },
      { date: `${year}-01-21`, amount: "400.00", name: "Synthetic Mounted Supplies" },
    ];
    for (const expense of expenses) {
      await request(app).post("/api/transactions").set(owner).send({
        ...expense, accountId, categoryId, type: "expense", amount: money(expense.amount),
        ownerUserId: null, isPrivate: false, idempotencyKey: randomUUID(),
      }).expect(201);
    }
    await expectProgress(1, "550.00", "450.00");
    expect((await getPreferences(owner)).body.data.preferences.autoRolloverBudget).toBe(false);
    expect((await putPreferences(true)).body.data.preferences.autoRolloverBudget).toBe(true);
    expect((await getPreferences(member)).body.data.preferences.autoRolloverBudget).toBe(true);
    expect(await readPreferences()).toMatchObject([{ autoRolloverBudget: true, rolloverPercentage: 100 }]);

    const before = await readFinancialState();
    expect(before.plan).toMatchObject([{ amount: "1000.00", currency: "ZMW", rolloverEnabled: true }]);
    expect(before.account).toMatchObject([{ initialBalance: "1000.00", balance: "450.00", currency: "ZMW" }]);
    expect(before.postings).toMatchObject(expenses.map(({ date, amount }) => ({
      date, amount, currency: "ZMW", accountId, categoryId, ownerUserId: null, isPrivate: false,
      postingMode: "posted", postedBalanceDelta: "-" + amount,
    })));
    expect(before.periods).toEqual([]);
    expect(before.periodAudits).toEqual([]);

    expect(await february.read()).toEqual([]);
    const first = await postRollover(app, householdId, february, februaryAt, ownedJournalIds);
    expect(first.ownedCalls).toEqual([februaryAt]);
    const completed = await expectCompletedRun(first, february, februaryAt, 1);
    const carried = await readFinancialState();
    const period = {
      budgetId, startDate: `${year}-02-01`, endDate: marchAt.toISOString().slice(0, 10), budgetAmount: "1000.00",
      currency: "ZMW", spentAmount: "0.00", rolloverIn: "450.00",
    };
    expect(carried.periods).toMatchObject([{ ...period, version: 1 }]);
    expect(carried.periodAudits).toMatchObject([{
      householdId, userId: null, entityType: "budget_period", entityId: carried.periods[0].id,
      action: "CREATE", details: { source: "budget_rollover", newValue: period },
    }]);
    expect(carried).toEqual({ ...before, periods: carried.periods, periodAudits: carried.periodAudits });
    await expectProgress(2, "0.00", "1450.00");

    const replayAt = new Date(februaryAt.getTime() + 60_000);
    const replay = await postRollover(app, householdId, february, replayAt, ownedJournalIds);
    expect(replay.workerCalls).toBe(0);
    expect(replay.response.body).toMatchObject({
      success: true, jobs: [{ name: JOB_NAME, status: "skipped", reason: "PERIOD_DONE" }],
    });
    expect(await february.read()).toEqual(completed);
    expect(await readFinancialState()).toEqual(carried);
    await expectProgress(2, "0.00", "1450.00");

    await expectProgress(3, "0.00", "2450.00");
    expect((await putPreferences(false)).body.data.preferences.autoRolloverBudget).toBe(false);
    expect((await getPreferences(member)).body.data.preferences.autoRolloverBudget).toBe(false);
    expect(await readPreferences()).toMatchObject([{ autoRolloverBudget: false, rolloverPercentage: 100 }]);
    expect(await march.read()).toEqual([]);
    const disabled = await postRollover(app, householdId, march, marchAt, ownedJournalIds);
    expect(disabled.ownedCalls).toEqual([marchAt]);
    await expectCompletedRun(disabled, march, marchAt, 0);
    await expectProgress(3, "0.00", "1000.00");
    expect(await february.read()).toEqual(completed);
    expect(await readFinancialState()).toEqual(carried);
  } finally {
    vi.unstubAllEnvs();
    if (ownedJournalIds.size > 0) {
      await db.delete(jobs).where(inArray(jobs.id, [...ownedJournalIds]));
    }
    await db.delete(outboxEvents).where(eq(outboxEvents.householdId, householdId));
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(merchants).where(eq(merchants.householdId, householdId));
    await db.delete(accounts).where(eq(accounts.id, accountId));
    await db.delete(households).where(eq(households.id, householdId));
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = ANY($1::text[])", [userIds]);
    await db.delete(auditLogs).where(inArray(auditLogs.userId, userIds));
    await pool.query("DELETE FROM security_audit_logs WHERE user_id = ANY($1::uuid[]) OR target_user_id = ANY($1::uuid[])", [userIds]);
    await db.delete(users).where(inArray(users.id, userIds));
  }
}, 60_000);
