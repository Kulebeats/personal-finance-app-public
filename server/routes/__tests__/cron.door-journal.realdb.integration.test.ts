/**
 * The HTTP cron door shares the scheduler's advisory locks and job journal
 * (real HTTP, real Postgres):
 *   - a period whose lock another runner holds answers 409 and journals nothing;
 *   - a run is journaled under the scheduler's name and period identity;
 *   - a period the scheduler already completed is not run again (200, PERIOD_DONE),
 *     so the door cannot post recurring transactions alongside the scheduler;
 *   - a budget rollover period the scheduler already completed is not replayed
 *     (200, PERIOD_DONE): no period, audit or second journal row (NEW-16);
 *   - jobs held back from the scheduler are refused (409 JOB_HELD).
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { and, eq, inArray, or } from "drizzle-orm";
import {
  accounts, auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdPreferences, households, jobs,
  recurringTransactionHistory, recurringTransactionLinks, recurringTransactions, transactions,
} from "@shared/schema";
import { db, pool } from "../../db";
import { SCHEDULER_LOCK_NAMESPACE } from "../../core/scheduling/advisoryLock";
import { SCHEDULED_JOB_SPECS } from "../../core/scheduling/jobCatalog";
import { SCHEDULED_RUN_PREFIX } from "../../core/scheduling/jobJournal";
import { periodIdentity, scheduledSlotAtOrBefore } from "../../core/scheduling/schedulePeriod";
import { recordRecurringDenomination } from "../../services/recurring/RecurringDenomination";
import { budgetService } from "../../services/budget/BudgetService";
import { getTestApp } from "../../__tests__/fixtures";

const CRON_SECRET = "synthetic-cron-door-journal";
/** Generous for one HTTP round trip; far below the scheduler's 15-minute job-lock wait. */
const DOOR_ANSWER_BOUND_MS = 10_000;
let app: Awaited<ReturnType<typeof getTestApp>>;

function periodOf(name: string): { identity: string; scheduledFor: Date } {
  const spec = SCHEDULED_JOB_SPECS.find((candidate) => candidate.name === name);
  if (!spec) throw new Error(`no catalogued job ${name}`);
  const scheduledFor = scheduledSlotAtOrBefore(spec.cron, new Date());
  return { identity: periodIdentity(name, scheduledFor), scheduledFor };
}

async function journalRows(name: string, identity: string) {
  return db.select({ id: jobs.id, status: jobs.status }).from(jobs)
    .where(and(eq(jobs.name, `${SCHEDULED_RUN_PREFIX}${name}`), eq(jobs.idempotencyKey, identity)))
    .orderBy(jobs.id);
}

async function clearPeriod(name: string, identity: string): Promise<void> {
  await db.delete(jobs).where(and(eq(jobs.name, `${SCHEDULED_RUN_PREFIX}${name}`), eq(jobs.idempotencyKey, identity)));
}

const touched: { name: string; identity: string }[] = [];
const post = (route: string) => request(app).post(`/api/cron/${route}`).set("x-cron-secret", CRON_SECRET);

beforeAll(async () => {
  app = await getTestApp();
}, 60_000);

// The test derives the period from the same clock the door reads: frozen for
// each test, so a slot boundary between the two reads cannot split them.
// Safe only because the door never waits for the job lock (jobLockWaitMs 0):
// the scheduler's bounded wait (advisoryLock.ts waitForJobLock) measures its
// deadline with Date.now(), so under a frozen clock a test that ran the
// scheduler's default wait against a held job lock would never time out.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  for (const { name, identity } of touched) await clearPeriod(name, identity);
});

describe("the cron door shares the scheduler's lock and journal", () => {
  it("answers 409 and journals nothing while another runner holds the period lock", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    const { identity } = periodOf("budget.alerts");
    touched.push({ name: "budget.alerts", identity });
    await clearPeriod("budget.alerts", identity);
    const blocker = await pool.connect();
    try {
      // The scheduler's period lock (advisoryLock.ts), held by another runner.
      await blocker.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`scheduler-period:${identity}`]);

      const response = await post("budget-alerts");

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ success: false, jobs: [{ name: "budget.alerts", status: "skipped", reason: "PERIOD_HELD" }] });
      expect(await journalRows("budget.alerts", identity)).toEqual([]);
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`scheduler-period:${identity}`]).catch(() => undefined);
      blocker.release();
    }
  }, 60_000);

  it("answers 409 JOB_BUSY at once, without waiting, while another period of the job holds its job lock", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    const { identity } = periodOf("budget.alerts");
    touched.push({ name: "budget.alerts", identity });
    await clearPeriod("budget.alerts", identity);
    const lockKey = SCHEDULED_JOB_SPECS.find((spec) => spec.name === "budget.alerts")?.lockKey;
    const blocker = await pool.connect();
    try {
      // The scheduler's job lock (advisoryLock.ts), held by an earlier period's run.
      await blocker.query("SELECT pg_advisory_lock($1, $2)", [SCHEDULER_LOCK_NAMESPACE, lockKey]);
      const startedAt = performance.now();

      const response = await post("budget-alerts");

      // The scheduler would wait up to 15 minutes here; the door asks for no wait.
      expect(performance.now() - startedAt).toBeLessThan(DOOR_ANSWER_BOUND_MS);
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ success: false, jobs: [{ name: "budget.alerts", status: "skipped", reason: "JOB_BUSY" }] });
      expect(await journalRows("budget.alerts", identity)).toEqual([]);
    } finally {
      await blocker.query("SELECT pg_advisory_unlock($1, $2)", [SCHEDULER_LOCK_NAMESPACE, lockKey]).catch(() => undefined);
      blocker.release();
    }
  }, 60_000);

  it("journals a door run under the scheduler's name and period, and does not run that period twice", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    const { identity } = periodOf("budget.alerts");
    touched.push({ name: "budget.alerts", identity });
    await clearPeriod("budget.alerts", identity);

    const first = await post("budget-alerts");
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true, jobs: [{ name: "budget.alerts", status: "completed" }] });
    expect((await journalRows("budget.alerts", identity)).map((row) => row.status)).toEqual(["completed"]);

    const second = await post("budget-alerts");
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ success: true, jobs: [{ name: "budget.alerts", status: "skipped", reason: "PERIOD_DONE" }] });
    expect(await journalRows("budget.alerts", identity)).toHaveLength(1);
  }, 60_000);

  it("does not post recurring transactions for a period the scheduler already completed", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    const { identity, scheduledFor } = periodOf("recurring.materialize");
    touched.push({ name: "recurring.materialize", identity });
    await clearPeriod("recurring.materialize", identity);
    // The scheduler's completed run of this period, as jobJournal.ts writes it.
    await db.insert(jobs).values({
      name: `${SCHEDULED_RUN_PREFIX}recurring.materialize`, status: "completed", attempts: 1, maxAttempts: 1,
      runAt: scheduledFor, startedAt: new Date(), completedAt: new Date(), idempotencyKey: identity,
      payload: { scheduledFor: scheduledFor.toISOString() }, result: { processed: 0 },
    });

    const response = await post("recurring");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, jobs: [{ name: "recurring.materialize", status: "skipped", reason: "PERIOD_DONE" }] });
    expect(await journalRows("recurring.materialize", identity)).toHaveLength(1);
  }, 60_000);

  it("materializes a due rule only in the household whose calendar reached its due date", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    // 03:05 on Jan 15 in Lusaka and 17:05 on Jan 14 in Los Angeles.
    vi.setSystemTime(new Date("2031-01-15T01:05:00.000Z"));
    const name = "recurring.materialize";
    const { identity } = periodOf(name);
    touched.push({ name, identity });
    await clearPeriod(name, identity);

    const dueDate = "2031-01-15";
    const lusaka = { id: randomUUID(), accountId: randomUUID(), ruleId: randomUUID(), timeZone: "Africa/Lusaka" };
    const losAngeles = { id: randomUUID(), accountId: randomUUID(), ruleId: randomUUID(), timeZone: "America/Los_Angeles" };
    const fixtures = [lusaka, losAngeles];
    const householdIds = fixtures.map(fixture => fixture.id);
    const ruleIds = fixtures.map(fixture => fixture.ruleId);
    const fixturePostingIds = db.select({ id: transactions.id }).from(transactions)
      .where(inArray(transactions.householdId, householdIds));
    const readLedger = () => db.select().from(transactions).where(inArray(transactions.householdId, householdIds))
      .orderBy(transactions.id);
    const readRules = () => db.select().from(recurringTransactions).where(inArray(recurringTransactions.id, ruleIds))
      .orderBy(recurringTransactions.id);
    const readOccurrenceEvidence = async () => ({
      links: await db.select().from(recurringTransactionLinks)
        .where(inArray(recurringTransactionLinks.recurringTransactionId, ruleIds)).orderBy(recurringTransactionLinks.id),
      history: await db.select().from(recurringTransactionHistory)
        .where(inArray(recurringTransactionHistory.recurringTransactionId, ruleIds)).orderBy(recurringTransactionHistory.id),
      audits: await db.select().from(auditLogs)
        .where(or(inArray(auditLogs.householdId, householdIds), inArray(auditLogs.entityId, fixturePostingIds)))
        .orderBy(auditLogs.id),
    });
    const expectOccurrenceAdded = (
      before: Awaited<ReturnType<typeof readOccurrenceEvidence>>,
      after: Awaited<ReturnType<typeof readOccurrenceEvidence>>,
      posting: typeof transactions.$inferSelect,
    ) => {
      expect(after.links).toHaveLength(before.links.length + 1);
      expect(after.links).toEqual(expect.arrayContaining([...before.links, expect.objectContaining({
        recurringTransactionId: posting.recurringTransactionId, transactionId: posting.id,
        matchMethod: "auto", matchConfidence: 100, status: "linked",
        expectedDate: dueDate, actualDate: dueDate, expectedAmount: "12.35", actualAmount: "12.35",
      })]));
      expect(after.history).toHaveLength(before.history.length + 1);
      expect(after.history).toEqual(expect.arrayContaining([...before.history, expect.objectContaining({
        recurringTransactionId: posting.recurringTransactionId, linkedTransactionId: posting.id,
        action: "processed", performedBy: null, newState: { nextDueDate: "2031-02-15" },
      })]));
      expect(after.audits).toHaveLength(before.audits.length + 1);
      expect(after.audits).toEqual(expect.arrayContaining([...before.audits, expect.objectContaining({
        householdId: posting.householdId, userId: null, action: "CREATE", entityType: "transaction", entityId: posting.id,
        details: expect.objectContaining({
          reason: "recurring_materialization", recurringTransactionId: posting.recurringTransactionId,
          occurrenceDate: dueDate, idempotencyKey: posting.idempotencyKey,
        }),
      })]));
    };
    const readBalances = async () => {
      const rows = await db.select({ id: accounts.id, balance: accounts.balance }).from(accounts)
        .where(inArray(accounts.householdId, householdIds));
      return Object.fromEntries(rows.map(({ id, balance }) => [id, balance]));
    };

    try {
      const seeded = await db.transaction(async tx => {
        await tx.insert(households).values(fixtures.map(({ id, timeZone }) => ({
          id, name: "Synthetic cron calendar household", timeZone, currency: "ZMW",
        })));
        await tx.insert(accounts).values(fixtures.map(({ id, accountId }) => ({
          id: accountId, householdId: id, name: "Synthetic checking account", type: "checking" as const,
          currency: "ZMW", balance: "100.00", initialBalance: "100.00",
        })));
        const rules = await tx.insert(recurringTransactions).values(fixtures.map(({ id, accountId, ruleId }) => ({
          id: ruleId, householdId: id, accountId, name: "Synthetic calendar expense",
          type: "expense" as const, amount: "12.35", frequency: "monthly" as const, dayOfMonth: 15,
          startDate: dueDate, nextDueDate: dueDate,
        }))).returning();
        for (const rule of rules) await recordRecurringDenomination(tx, rule, "ZMW", null, "manual_creation");
        return rules;
      });
      const seededEvidence = await readOccurrenceEvidence();
      expect(seededEvidence.links).toEqual([]);
      expect(seededEvidence.audits).toEqual([]);

      expect(identity).toBe(`${name}@2031-01-15T01:00:00.000Z`);
      expect(await journalRows(name, identity)).toEqual([]);
      const first = await post("recurring").expect(200);
      expect(first.body).toMatchObject({ success: true, jobs: [{ name, status: "completed" }] });

      const firstJournal = await journalRows(name, identity);
      expect(firstJournal.map(row => row.status)).toEqual(["completed"]);

      const ledger = await readLedger();
      expect(ledger).toEqual([expect.objectContaining({
        householdId: lusaka.id, accountId: lusaka.accountId, recurringTransactionId: lusaka.ruleId,
        date: dueDate, type: "expense", amount: "12.35", currency: "ZMW", postedBalanceDelta: "-12.35",
        source: "recurring", idempotencyKey: expect.any(String),
      })]);
      const balances = await readBalances();
      expect(balances).toEqual({ [lusaka.accountId]: "87.65", [losAngeles.accountId]: "100.00" });

      const rulesAfter = await readRules();
      expect(rulesAfter).toHaveLength(2);
      expect(rulesAfter.find(rule => rule.id === lusaka.ruleId)).toMatchObject({
        nextDueDate: "2031-02-15", lastOccurredDate: dueDate, totalOccurrences: 1,
      });
      expect(rulesAfter.find(rule => rule.id === losAngeles.ruleId)).toEqual(seeded.find(rule => rule.id === losAngeles.ruleId));
      const firstEvidence = await readOccurrenceEvidence();
      expectOccurrenceAdded(seededEvidence, firstEvidence, ledger[0]);

      const replay = await post("recurring").expect(200);
      expect(replay.body).toMatchObject({ success: true, jobs: [{ name, status: "skipped", reason: "PERIOD_DONE" }] });
      expect((await journalRows(name, identity)).map(row => row.status)).toEqual(["completed"]);
      expect(await journalRows(name, identity)).toEqual(firstJournal);
      expect(await readLedger()).toEqual(ledger);
      expect(await readBalances()).toEqual(balances);
      expect(await readRules()).toEqual(rulesAfter);
      expect(await readOccurrenceEvidence()).toEqual(firstEvidence);

      // 03:05 on Jan 16 in Lusaka and 17:05 on Jan 15 in Los Angeles.
      vi.setSystemTime(new Date("2031-01-16T01:05:00.000Z"));
      const { identity: nextIdentity } = periodOf(name);
      expect(nextIdentity).toBe(`${name}@2031-01-16T01:00:00.000Z`);
      expect(nextIdentity).not.toBe(identity);
      expect(await journalRows(name, nextIdentity)).toEqual([]);
      touched.push({ name, identity: nextIdentity });

      const next = await post("recurring").expect(200);
      expect(next.body).toMatchObject({ success: true, jobs: [{ name, status: "completed" }] });
      const nextJournal = await journalRows(name, nextIdentity);
      expect(nextJournal.map(row => row.status)).toEqual(["completed"]);
      expect(nextJournal[0].id).not.toBe(firstJournal[0].id);
      expect(await journalRows(name, identity)).toEqual(firstJournal);

      const nextLedger = await readLedger();
      expect(nextLedger).toHaveLength(2);
      expect(nextLedger.find(row => row.householdId === lusaka.id)).toEqual(ledger[0]);
      const losAngelesLedger = nextLedger.filter(row => row.householdId === losAngeles.id);
      expect(losAngelesLedger).toEqual([expect.objectContaining({
        householdId: losAngeles.id, accountId: losAngeles.accountId, recurringTransactionId: losAngeles.ruleId,
        date: dueDate, type: "expense", amount: "12.35", currency: "ZMW", postedBalanceDelta: "-12.35",
        source: "recurring", idempotencyKey: expect.any(String),
      })]);
      const [losAngelesPosting] = losAngelesLedger;
      expect(losAngelesPosting.idempotencyKey).not.toBe(ledger[0].idempotencyKey);
      const nextBalances = await readBalances();
      expect(nextBalances).toEqual({ [lusaka.accountId]: "87.65", [losAngeles.accountId]: "87.65" });

      const nextRules = await readRules();
      expect(nextRules).toHaveLength(2);
      expect(nextRules.find(rule => rule.id === lusaka.ruleId)).toEqual(rulesAfter.find(rule => rule.id === lusaka.ruleId));
      expect(nextRules.find(rule => rule.id === losAngeles.ruleId)).toMatchObject({
        nextDueDate: "2031-02-15", lastOccurredDate: dueDate, totalOccurrences: 1,
      });
      const nextEvidence = await readOccurrenceEvidence();
      expectOccurrenceAdded(firstEvidence, nextEvidence, losAngelesPosting);

      const nextReplay = await post("recurring").expect(200);
      expect(nextReplay.body).toMatchObject({ success: true, jobs: [{ name, status: "skipped", reason: "PERIOD_DONE" }] });
      expect(await journalRows(name, identity)).toEqual(firstJournal);
      expect(await journalRows(name, nextIdentity)).toEqual(nextJournal);
      expect(await readLedger()).toEqual(nextLedger);
      expect(await readBalances()).toEqual(nextBalances);
      expect(await readRules()).toEqual(nextRules);
      expect(await readOccurrenceEvidence()).toEqual(nextEvidence);
    } finally {
      // A wrong-audience audit without a household would survive the household cascade.
      await db.delete(auditLogs)
        .where(and(eq(auditLogs.entityType, "transaction"), inArray(auditLogs.entityId, fixturePostingIds)));
      await db.delete(households).where(inArray(households.id, householdIds));
    }
  }, 60_000);

  // NEW-16 / BGR-02: the mounted rollover door, for a period the scheduler
  // already completed, runs nothing: no period row, no audit row, no second
  // journal row. The control after it proves the seeded household is live: the
  // same worker, called directly at the same instant, does create the carry.
  it("does not replay budget rollover for a period the scheduler already completed", async () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    const name = "budget.rollover";
    const { identity, scheduledFor } = periodOf(name);
    touched.push({ name, identity });
    await clearPeriod(name, identity);
    const householdId = randomUUID(), groupId = randomUUID(), categoryId = randomUUID(), budgetId = randomUUID();
    const basis = new Date("2026-01-01T08:00:00Z");
    const periods = () => db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, budgetId));
    const audits = () => db.select().from(auditLogs).where(eq(auditLogs.householdId, householdId));
    const plan = () => db.select().from(budgets).where(eq(budgets.id, budgetId));
    try {
      await db.insert(households).values({ id: householdId, name: "Synthetic NEW-16 rollover door household", currency: "ZMW" });
      await db.insert(householdPreferences).values({ householdId, autoRolloverBudget: true, rolloverPercentage: 100 });
      await db.insert(categoryGroups).values({ id: groupId, householdId, name: "NEW-16 door group", type: "expenses",
        budgetMode: "by_category", displayOrder: 0 });
      await db.insert(categories).values({ id: categoryId, householdId, groupId, name: "NEW-16 door spending",
        includeInBudget: true, displayOrder: 0 });
      await db.insert(budgets).values({ id: budgetId, householdId, categoryId, name: "NEW-16 door rollover",
        amount: "1000.00", currency: "ZMW", period: "monthly", rolloverEnabled: true, createdAt: basis, updatedAt: basis,
        createdMonth: "2026-01-01", limitSinceMonth: "2026-01-01" });
      // The scheduler's completed run of this period, as jobJournal.ts writes it.
      await db.insert(jobs).values({
        name: `${SCHEDULED_RUN_PREFIX}${name}`, status: "completed", attempts: 1, maxAttempts: 1,
        runAt: scheduledFor, startedAt: new Date(), completedAt: new Date(), idempotencyKey: identity,
        payload: { scheduledFor: scheduledFor.toISOString() }, result: { createdCount: 0 },
      });
      const planBefore = await plan();

      const response = await post("budget-rollover");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, jobs: [{ name, status: "skipped", reason: "PERIOD_DONE" }] });
      expect((await journalRows(name, identity)).map(row => row.status)).toEqual(["completed"]);
      expect(await periods()).toEqual([]);
      expect(await audits()).toEqual([]);
      expect(await plan()).toEqual(planBefore);

      expect(await budgetService.processBudgetRollover(householdId, new Date())).toMatchObject({ created: 1, updated: 0, total: 1 });
      const [carried] = await periods();
      expect(carried).toMatchObject({ budgetId, currency: "ZMW" });
      expect(carried.rolloverIn).not.toBe("0.00");
      expect((await audits()).map(row => [row.entityType, row.entityId, row.action, row.userId]))
        .toEqual([["budget_period", carried.id, "CREATE", null]]);
    } finally {
      await db.delete(budgetPeriods).where(eq(budgetPeriods.budgetId, budgetId));
      await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
      await db.delete(budgets).where(eq(budgets.householdId, householdId));
      await db.delete(categories).where(eq(categories.householdId, householdId));
      await db.delete(categoryGroups).where(eq(categoryGroups.householdId, householdId));
      await db.delete(householdPreferences).where(eq(householdPreferences.householdId, householdId));
      await db.delete(households).where(eq(households.id, householdId));
    }
  }, 60_000);

  it.each(["goals-status", "market-data"])("refuses the held-back job behind POST /api/cron/%s", async (route) => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);

    const response = await post(route);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ success: false, error: { code: "JOB_HELD" } });
  }, 60_000);
});
