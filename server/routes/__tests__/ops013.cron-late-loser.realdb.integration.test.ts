/**
 * Mounted OPS-013 recurring door tests for a protected disposable database.
 * The competing runner bypasses advisory locks to model loss of exclusivity.
 * The HTTP request, job registry, journal, period lookup and money writes are real.
 */
import { randomUUID } from "node:crypto";
import { and, eq, lte, or, sql } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, households, jobs, recurringTransactionHistory,
  recurringTransactionLinks, recurringTransactions, transactions,
} from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { SCHEDULED_RUN_PREFIX } from "../../core/scheduling/jobJournal";
import { SCHEDULED_JOBS } from "../../core/scheduling/jobRegistry";
import {
  defaultJobRunDependencies, runScheduledJob, type JobRunDependencies,
} from "../../core/scheduling/scheduledJob";
import { db } from "../../db";
import { recurringRepository } from "../../repositories/RecurringRepository";
import { householdToday } from "../../services/householdCalendarToday";
import { recurringService } from "../../services/RecurringService";
import { DENOMINATION_ACTION, recordRecurringDenomination } from "../../services/recurring/RecurringDenomination";

const JOB_NAME = "recurring.materialize";
const CRON_SECRET = "synthetic-ops013-mounted";
const TEST_TIMEOUT_MS = 60_000;
const GATE_TIMEOUT_MS = 10_000;
const recurringJob = SCHEDULED_JOBS.find((job) => job.name === JOB_NAME);
if (!recurringJob) throw new Error("Missing recurring materialization job");

let app: Awaited<ReturnType<typeof getTestApp>>;

beforeAll(async () => {
  expect(recurringJob.cron).toBe("0 1 * * *");
  app = await getTestApp();
}, TEST_TIMEOUT_MS);

beforeEach(async () => {
  // Starting a slot can supersede a running attempt of this job in any period.
  expect(await db.select({ id: jobs.id }).from(jobs).where(and(
    eq(jobs.name, SCHEDULED_RUN_PREFIX + JOB_NAME), eq(jobs.status, "running"),
  )).limit(1), "no unrelated runs may be active").toEqual([]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const postRecurring = () => request(app).post("/api/cron/recurring").timeout({ deadline: 40_000 });
const signedPost = () => postRecurring().set("x-cron-secret", CRON_SECRET);

function journalFor(day: string) {
  const slot = new Date(day + "T01:00:00.000Z");
  const now = new Date(day + "T01:05:00.000Z");
  const key = JOB_NAME + "@" + slot.toISOString();
  const scope = and(eq(jobs.name, SCHEDULED_RUN_PREFIX + JOB_NAME), eq(jobs.idempotencyKey, key));
  const read = () => db.select().from(jobs).where(scope).orderBy(jobs.id);
  return { slot, now, key, scope, read };
}
type Period = ReturnType<typeof journalFor>;

function occurrence(day: string) {
  const householdId = randomUUID();
  const accountId = randomUUID();
  const ruleId = randomUUID();
  const nextMonth = new Date(day + "T00:00:00.000Z");
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const nextDueDate = nextMonth.toISOString().slice(0, 10);
  const auditScope = or(eq(auditLogs.householdId, householdId),
    sql`${auditLogs.details}->>'recurringTransactionId' = ${ruleId}`);

  const seed = () => db.transaction(async (tx) => {
    await tx.insert(households).values({
      id: householdId, name: "Synthetic OPS-013 household", currency: "ZMW", timeZone: "Africa/Lusaka",
    });
    await tx.insert(accounts).values({
      id: accountId, householdId, name: "Synthetic OPS-013 checking", type: "checking",
      currency: "ZMW", balance: "5000.00", initialBalance: "5000.00", isPrivate: false,
    });
    const [rule] = await tx.insert(recurringTransactions).values({
      id: ruleId, householdId, accountId, name: "Synthetic OPS-013 expense", amount: "100.00", type: "expense",
      frequency: "monthly", startDate: day, nextDueDate: day, isActive: true, isPaused: false,
    }).returning();
    await recordRecurringDenomination(tx, rule, "ZMW", null, "trusted_recovery");
  });

  const read = async () => {
    const [rule, balance, ledger, audit, links, history] = await Promise.all([
      db.select().from(recurringTransactions).where(eq(recurringTransactions.id, ruleId)),
      db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, accountId)),
      db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
      db.select().from(auditLogs).where(auditScope).orderBy(auditLogs.id),
      db.select().from(recurringTransactionLinks)
        .where(eq(recurringTransactionLinks.recurringTransactionId, ruleId)).orderBy(recurringTransactionLinks.id),
      db.select().from(recurringTransactionHistory)
        .where(eq(recurringTransactionHistory.recurringTransactionId, ruleId)).orderBy(recurringTransactionHistory.id),
    ]);
    return { rule, balance, ledger, audit, links, history };
  };

  return { householdId, accountId, ruleId, day, nextDueDate, auditScope, seed, read };
}
type Occurrence = ReturnType<typeof occurrence>;
type FinancialState = Awaited<ReturnType<Occurrence["read"]>>;

async function inPeriod(
  day: string,
  exercise: (period: Period, fixture: Occurrence, baseline: FinancialState) => Promise<void>,
  takeoverDay?: string,
) {
  const period = journalFor(day);
  const reservedPeriods = takeoverDay ? [period, journalFor(takeoverDay)] : [period];
  for (const reserved of reservedPeriods) {
    expect(await reserved.read(), `reserved period ${reserved.key} must start empty`).toEqual([]);
  }
  // At 01:05 UTC every household's local date is at most the UTC date.
  // Old fixture dates leave other suites' rules outside this whole-database job.
  expect(await db.select({ id: recurringTransactions.id }).from(recurringTransactions).where(and(
    eq(recurringTransactions.isActive, true), eq(recurringTransactions.isPaused, false),
    lte(recurringTransactions.nextDueDate, takeoverDay ?? day),
  )).limit(1), "no unrelated rules may be due").toEqual([]);

  const fixture = occurrence(day);
  const previousTime = new Date();
  vi.setSystemTime(period.now);
  try {
    await fixture.seed();
    const baseline = await fixture.read();
    expect(baseline).toEqual({
      balance: [{ balance: "5000.00" }], ledger: [], audit: [], links: [],
      rule: [expect.objectContaining({ id: fixture.ruleId, nextDueDate: day, lastOccurredDate: null, totalOccurrences: 0 })],
      history: [expect.objectContaining({
        recurringTransactionId: fixture.ruleId, action: DENOMINATION_ACTION,
        newState: expect.objectContaining({ currency: "ZMW", amount: "100.00" }),
      })],
    });
    await exercise(period, fixture, baseline);
  } finally {
    vi.setSystemTime(previousTime);
    await db.transaction(async (tx) => {
      // These exact job periods were empty before the test owned them.
      for (const reserved of reservedPeriods) await tx.delete(jobs).where(reserved.scope);
      await tx.delete(auditLogs).where(fixture.auditScope);
      await tx.delete(households).where(eq(households.id, fixture.householdId));
    });
    for (const reserved of reservedPeriods) expect(await reserved.read(), `journal after cleanup for ${reserved.key}`).toEqual([]);
    expect(await fixture.read(), "financial rows after cleanup")
      .toEqual({ rule: [], balance: [], ledger: [], audit: [], links: [], history: [] });
    expect(await db.select().from(households).where(eq(households.id, fixture.householdId))).toEqual([]);
  }
}

async function expectBooked(fixture: Occurrence, baseline: FinancialState) {
  const booked = await fixture.read();
  expect(booked.balance).toEqual([{ balance: "4900.00" }]);
  expect(booked.rule).toEqual([{
    ...baseline.rule[0], nextDueDate: fixture.nextDueDate, lastOccurredDate: fixture.day, totalOccurrences: 1,
    updatedAt: expect.any(Date),
  }]);
  expect(booked.ledger).toEqual([expect.objectContaining({
    householdId: fixture.householdId, accountId: fixture.accountId, recurringTransactionId: fixture.ruleId,
    date: fixture.day, amount: "100.00", currency: "ZMW", type: "expense", postedBalanceDelta: "-100.00",
    source: "recurring",
  })]);
  const transactionId = booked.ledger[0].id;
  expect(booked.audit).toEqual([expect.objectContaining({
    householdId: fixture.householdId, userId: null, entityType: "transaction", action: "CREATE", entityId: transactionId,
    details: expect.objectContaining({
      reason: "recurring_materialization", recurringTransactionId: fixture.ruleId, occurrenceDate: fixture.day,
    }),
  })]);
  expect(booked.links).toEqual([expect.objectContaining({
    recurringTransactionId: fixture.ruleId, transactionId, matchMethod: "auto", status: "linked",
    expectedDate: fixture.day, actualDate: fixture.day, expectedAmount: "100.00", actualAmount: "100.00",
  })]);
  const [receipt] = baseline.history;
  expect(booked.history.find((row) => row.id === receipt.id)).toEqual(receipt);
  expect(booked.history.filter((row) => row.id !== receipt.id)).toEqual([expect.objectContaining({
    recurringTransactionId: fixture.ruleId, action: "processed", linkedTransactionId: transactionId,
    newState: { nextDueDate: fixture.nextDueDate },
  })]);
  return booked;
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function holdBeforeWrite() {
  const entered = deferred();
  const released = deferred();
  return {
    async pause() {
      entered.release();
      await released.promise;
    },
    async waitForEntry(task: PromiseLike<unknown>, label: string) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered.promise,
          Promise.resolve(task).then(() => { throw new Error(label + " finished before reaching the gate"); }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(label + " did not reach the gate")), GATE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    release: released.release,
  };
}

// Only the direct competitor bypasses locking. Its journal and fence are the scheduler's.
const unlocked: JobRunDependencies = {
  ...defaultJobRunDependencies,
  withLock: async (_request, work) => ({
    acquired: true, result: await work({ isLost: () => false, onRenewed: () => undefined }),
  }),
};

function expectPeriodRow(period: Period, row: unknown, status: string, lastError: string | null) {
  expect(row).toMatchObject({
    name: SCHEDULED_RUN_PREFIX + JOB_NAME, idempotencyKey: period.key, runAt: period.slot, status, lastError,
    payload: { scheduledFor: period.slot.toISOString() },
  });
}

const scenarios = [
  { label: "returns 200 when the same period has already completed", day: "2003-05-11", completed: true },
  { label: "returns 500 while the same-period replacement is running", day: "2003-05-15", completed: false },
  {
    label: "returns 500 when a run of a different period took over, and a retry books once", day: "2003-05-22", completed: false,
    otherDay: "2003-05-19",
  },
];

describe("POST /api/cron/recurring late loser (OPS-013, real Postgres)", () => {
  it.each(scenarios)("$label", async ({ day, completed, otherDay }) => {
    await inPeriod(day, async (period, fixture, baseline) => {
      await postRecurring().expect(403);
      expect(await period.read()).toEqual([]);
      expect(await fixture.read()).toEqual(baseline);

      const original = holdBeforeWrite();
      const replacement = holdBeforeWrite();
      const gates = [original, replacement];
      const realProcess = recurringService.processRecurring;
      const process = vi.spyOn(recurringService, "processRecurring").mockImplementation(async function (
        this: typeof recurringService, ...args: Parameters<typeof realProcess>
      ) {
        if (args[0] === fixture.householdId) await gates.shift()?.pause();
        return realProcess.apply(this, args);
      });

      const started: Promise<unknown>[] = [];
      const track = <T>(task: Promise<T>) => {
        started.push(task);
        void task.catch(() => undefined);
        return task;
      };

      try {
        const loser = track(Promise.resolve(signedPost()));
        await original.waitForEntry(loser, "original HTTP run");
        const initial = await period.read();
        expect(initial).toHaveLength(1);
        const [originalRow] = initial;
        expectPeriodRow(period, originalRow, "running", null);
        expect(await fixture.read()).toEqual(baseline);

        const winner = track(runScheduledJob(recurringJob, unlocked, period.now));
        await replacement.waitForEntry(winner, "replacement run");
        const takeover = await period.read();
        expect(takeover).toHaveLength(2);
        const superseded = takeover.find((row) => row.id === originalRow.id);
        const replacementRow = takeover.find((row) => row.id !== originalRow.id);
        expectPeriodRow(period, superseded, "failed", "RUN_SUPERSEDED");
        expectPeriodRow(period, replacementRow, "running", null);
        expect(superseded?.result).toBeNull();
        expect(await fixture.read()).toEqual(baseline);

        const expectLateLoser = async (periodCompleted: boolean) => {
          original.release();
          const response = await loser;
          expect(response.status).toBe(periodCompleted ? 200 : 500);
          expect(response.body).toMatchObject({
            success: periodCompleted,
            jobs: [{ name: JOB_NAME, status: "failed", errorCode: "RUN_SUPERSEDED", periodCompleted }],
          });
        };

        if (otherDay) {
          const retired = [superseded, { ...replacementRow, status: "failed", lastError: "RUN_SUPERSEDED",
            completedAt: expect.any(Date), updatedAt: expect.any(Date) }];
          const expectRetired = async () => {
            const journal = await period.read();
            expect(journal).toHaveLength(2);
            expect(journal).toEqual(expect.arrayContaining(retired));
          };
          // Both attempts are paused. The other slot retires them and books its own rule only.
          await inPeriod(otherDay, async (otherPeriod, otherFixture, otherBaseline) => {
            const other = await runScheduledJob(recurringJob, unlocked, otherPeriod.now);
            expect(other).toEqual({ status: "completed", summary: { processed: 1, failed: 0 } });
            const otherRows = await otherPeriod.read();
            expect(otherRows).toHaveLength(1);
            expect(otherPeriod.key).not.toBe(period.key);
            expectPeriodRow(otherPeriod, otherRows[0], "completed", null);
            const otherBooked = await expectBooked(otherFixture, otherBaseline);
            await expectRetired();
            expect(await fixture.read()).toEqual(baseline);

            // Read the earlier completion while the HTTP run resumes on its own due day.
            vi.setSystemTime(period.now);
            await expectLateLoser(false);
            expect(await otherPeriod.read()).toEqual(otherRows);
            expect(await otherFixture.read()).toEqual(otherBooked);
            await expectRetired();
            expect(await fixture.read()).toEqual(baseline);

            // The replacement never lost its lease flag; only the other period's start fences it.
            replacement.release();
            expect(await winner).toEqual({ status: "failed", errorCode: "RUN_SUPERSEDED", summary: null });
            await expectRetired();
            expect(await fixture.read()).toEqual(baseline);
            expect(await otherFixture.read()).toEqual(otherBooked);
          });

          // This period is still to do: a retry books its occurrence once.
          const retry = await signedPost().expect(200);
          expect(retry.body).toMatchObject({ success: true, jobs: [{ name: JOB_NAME, status: "completed" }] });
          await expectBooked(fixture, baseline);
          return;
        } else {
          if (completed) {
            replacement.release();
            expect(await winner).toEqual({ status: "completed", summary: { processed: 1, failed: 0 } });
          }
          const beforeLoser = completed ? await expectBooked(fixture, baseline) : baseline;
          const beforeLoserJournal = await period.read();
          expectPeriodRow(period, beforeLoserJournal.find((row) => row.id === replacementRow?.id),
            completed ? "completed" : "running", null);

          await expectLateLoser(completed);
          expect(await period.read()).toEqual(beforeLoserJournal);
          expect(await fixture.read()).toEqual(beforeLoser);
        }

        replacement.release();
        expect(await winner).toEqual({ status: "completed", summary: { processed: 1, failed: 0 } });
        const finalRows = await period.read();
        expect(finalRows).toHaveLength(2);
        expect(finalRows.find((row) => row.id === originalRow.id)).toEqual(superseded);
        expectPeriodRow(period, finalRows.find((row) => row.id === replacementRow?.id), "completed", null);
        const booked = await expectBooked(fixture, baseline);

        const replay = await signedPost().expect(200);
        expect(replay.body).toMatchObject({
          success: true, jobs: [{ name: JOB_NAME, status: "skipped", reason: "PERIOD_DONE" }],
        });
        expect(await period.read()).toEqual(finalRows);
        expect(await fixture.read()).toEqual(booked);
      } finally {
        original.release();
        replacement.release();
        await Promise.allSettled(started);
        process.mockRestore();
      }
    });
  }, TEST_TIMEOUT_MS);

  it("fences yesterday's HTTP run before the next daily slot books the original occurrence", async () => {
    const nextDay = "2003-05-29";
    const nextPeriod = journalFor(nextDay);
    await inPeriod("2003-05-28", async (period, fixture, baseline) => {
      const original = holdBeforeWrite();
      const replacement = holdBeforeWrite();
      const gates = [original, replacement];
      const realProcess = recurringService.processRecurring;
      const process = vi.spyOn(recurringService, "processRecurring").mockImplementation(async function (
        this: typeof recurringService, ...args: Parameters<typeof realProcess>
      ) {
        if (args[0] === fixture.householdId) await gates.shift()?.pause();
        return realProcess.apply(this, args);
      });
      const started: Promise<unknown>[] = [];

      try {
        expect(await householdToday(db, fixture.householdId)).toBe(fixture.day);
        const loser = Promise.resolve(signedPost());
        started.push(loser);
        await original.waitForEntry(loser, "previous day's HTTP run");
        const initial = await period.read();
        expect(initial).toHaveLength(1);
        expectPeriodRow(period, initial[0], "running", null);
        expect(await nextPeriod.read()).toEqual([]);
        expect(await fixture.read()).toEqual(baseline);

        vi.setSystemTime(nextPeriod.now);
        expect(await householdToday(db, fixture.householdId)).toBe(nextDay);
        const winner = runScheduledJob(recurringJob, unlocked, nextPeriod.now);
        started.push(winner);
        await replacement.waitForEntry(winner, "next day's run");
        const retired = await period.read();
        const active = await nextPeriod.read();
        expect(retired).toHaveLength(1);
        expect(active).toHaveLength(1);
        expectPeriodRow(period, retired[0], "failed", "RUN_SUPERSEDED");
        expect(retired[0]).toMatchObject({ id: initial[0].id, result: null, completedAt: expect.any(Date) });
        expectPeriodRow(nextPeriod, active[0], "running", null);

        original.release();
        const response = await loser;
        expect(response.status).toBe(500);
        expect(response.body).toMatchObject({ success: false, jobs: [{
          name: JOB_NAME, status: "failed", errorCode: "RUN_SUPERSEDED", periodCompleted: false, summary: null,
        }] });
        expect(await period.read()).toEqual(retired);
        expect(await nextPeriod.read()).toEqual(active);
        expect(await fixture.read()).toEqual(baseline);

        replacement.release();
        const summary = { processed: 1, failed: 0 };
        expect(await winner).toEqual({ status: "completed", summary });
        const completed = await nextPeriod.read();
        expect(completed).toHaveLength(1);
        expectPeriodRow(nextPeriod, completed[0], "completed", null);
        expect(completed[0]).toMatchObject({ id: active[0].id, result: summary });
        expect(await period.read()).toEqual(retired);
        const booked = await expectBooked(fixture, baseline);

        const replay = await signedPost().expect(200);
        expect(replay.body).toMatchObject({
          success: true, jobs: [{ name: JOB_NAME, status: "skipped", reason: "PERIOD_DONE" }],
        });
        expect(await period.read()).toEqual(retired);
        expect(await nextPeriod.read()).toEqual(completed);
        expect(await fixture.read()).toEqual(booked);
      } finally {
        original.release();
        replacement.release();
        await Promise.allSettled(started);
        process.mockRestore();
      }
    }, nextDay);
  }, TEST_TIMEOUT_MS);

  it("returns a bounded 500 for a write failure and lets a same-period retry book once", async () => {
    await inPeriod("2003-05-26", async (period, fixture, baseline) => {
      const failureMessage = "synthetic OPS-013 rollback after the history write";
      const realHistory = recurringRepository.logHistory;
      let faultCount = 0;
      const history = vi.spyOn(recurringRepository, "logHistory").mockImplementation(async function (
        this: typeof recurringRepository, ...args: Parameters<typeof realHistory>
      ) {
        const row = await realHistory.apply(this, args);
        if (row.recurringTransactionId === fixture.ruleId && row.action === "processed") {
          faultCount += 1;
          throw new Error(failureMessage);
        }
        return row;
      });

      let failedRow: typeof jobs.$inferSelect;
      try {
        const failed = await signedPost().expect(500);
        expect(faultCount).toBe(1);
        expect(failed.body).toEqual({
          success: false, timestamp: period.now.toISOString(),
          jobs: [{ name: JOB_NAME, status: "failed", errorCode: "PARTIAL_FAILURE", summary: { processed: 0, failed: 1 } }],
        });
        expect(failed.text).not.toContain(failureMessage);
        const failedRows = await period.read();
        expect(failedRows).toHaveLength(1);
        [failedRow] = failedRows;
        expectPeriodRow(period, failedRow, "failed", "PARTIAL_FAILURE");
        expect(failedRow.result).toEqual({ processed: 0, failed: 1 });
        expect(await fixture.read()).toEqual(baseline);
      } finally {
        history.mockRestore();
      }

      const retry = await signedPost().expect(200);
      expect(retry.body).toMatchObject({
        success: true, jobs: [{ name: JOB_NAME, status: "completed", summary: { processed: 1, failed: 0 } }],
      });
      const retriedRows = await period.read();
      expect(retriedRows).toHaveLength(2);
      expect(retriedRows.find((row) => row.id === failedRow.id)).toEqual(failedRow);
      expectPeriodRow(period, retriedRows.find((row) => row.id !== failedRow.id), "completed", null);
      await expectBooked(fixture, baseline);
    });
  }, TEST_TIMEOUT_MS);
});
