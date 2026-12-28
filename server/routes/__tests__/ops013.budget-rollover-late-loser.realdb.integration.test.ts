/**
 * OPS-013: the mounted budget rollover door when a newer run of the same period
 * takes over. The older run has already read its figures; an expense dated last
 * month then arrives, and the newer run reads the later figures. The older run
 * must leave the newer run's period and audit rows alone. The competing runner
 * bypasses the advisory locks to model lost exclusivity; the request, journal,
 * reads and writes are real. Other households are left out of the job.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts, auditLogs, budgetPeriods, budgets, categories, categoryGroups, householdPreferences, households, jobs, transactions,
} from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { SCHEDULED_RUN_PREFIX } from "../../core/scheduling/jobJournal";
import { SCHEDULED_JOBS } from "../../core/scheduling/jobRegistry";
import { defaultJobRunDependencies, runScheduledJob, type JobRunDependencies } from "../../core/scheduling/scheduledJob";
import { db } from "../../db";
import { budgetRepository } from "../../repositories/BudgetRepository";
import { budgetService } from "../../services/BudgetService";

const JOB_NAME = "budget.rollover";
const CRON_SECRET = "synthetic-ops013-rollover";
const GATE_TIMEOUT_MS = 10_000;
const PERIOD = { startDate: "2003-06-01", endDate: "2003-06-30" };
const rolloverJob = SCHEDULED_JOBS.find((job) => job.name === JOB_NAME);
if (!rolloverJob) throw new Error("Missing budget rollover job");

let app: Awaited<ReturnType<typeof getTestApp>>;
beforeAll(async () => {
  expect(rolloverJob.cron).toBe("45 1 * * *");
  app = await getTestApp();
}, 60_000);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const post = () => request(app).post("/api/cron/budget-rollover").set("x-cron-secret", CRON_SECRET).timeout({ deadline: 40_000 });

const unlocked: JobRunDependencies = {
  ...defaultJobRunDependencies,
  withLock: async (_request, work) => ({
    acquired: true, result: await work({ isLost: () => false, onRenewed: () => undefined }),
  }),
};

/** A point a run waits at until the test lets it go on. */
function gate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return {
    release,
    async pause() { enter(); await released; },
    async reached(task: Promise<unknown>, label: string) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          task.then(() => { throw new Error(`${label} finished before it reached its write`); }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} did not reach its write`)), GATE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** A 1000.00 budget from May 2003 with 550.00 spent that month: June carries 450.00. */
function fixture() {
  const householdId = randomUUID(), accountId = randomUUID(), groupId = randomUUID(), categoryId = randomUUID(), budgetId = randomUUID();
  const since = new Date("2003-05-01T08:00:00Z");
  const spendInMay = (amount: string) => db.insert(transactions).values({ householdId, accountId, categoryId, date: "2003-05-10",
    name: "OPS-013 May expense", amount, currency: "ZMW", type: "expense", source: "manual", isPending: false, isPrivate: false });
  const seed = async (hasPeriod: boolean) => {
    await db.insert(households).values({ id: householdId, name: "Synthetic OPS-013 rollover household", currency: "ZMW" });
    await db.insert(householdPreferences).values({ householdId, autoRolloverBudget: true, rolloverPercentage: 100 });
    await db.insert(accounts).values({ id: accountId, householdId, name: "OPS-013 checking", type: "checking", currency: "ZMW",
      balance: "5000.00", initialBalance: "5000.00", isPrivate: false });
    await db.insert(categoryGroups).values({ id: groupId, householdId, name: "OPS-013 group", type: "expenses", budgetMode: "by_category", displayOrder: 0 });
    await db.insert(categories).values({ id: categoryId, householdId, groupId, name: "OPS-013 spending", includeInBudget: true, displayOrder: 0 });
    await db.insert(budgets).values({ id: budgetId, householdId, categoryId, name: "OPS-013 budget", amount: "1000.00", currency: "ZMW",
      period: "monthly", rolloverEnabled: true, createdAt: since, updatedAt: since, createdMonth: "2003-05-01", limitSinceMonth: "2003-05-01" });
    // A limit someone set for June by hand; the job may refresh its carry only.
    if (hasPeriod) await db.insert(budgetPeriods).values({ budgetId, ...PERIOD, budgetAmount: "1200.00", currency: "ZMW",
      spentAmount: "0.00", rolloverIn: "0.00", version: 3 });
    await spendInMay("550.00");
  };
  const read = async () => ({
    periods: await db.select().from(budgetPeriods).where(eq(budgetPeriods.budgetId, budgetId)),
    audits: await db.select().from(auditLogs).where(eq(auditLogs.householdId, householdId)).orderBy(auditLogs.id),
  });
  const clean = async () => {
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
  };
  return { householdId, budgetId, seed, spendInMay, read, clean };
}

describe("POST /api/cron/budget-rollover late loser (OPS-013, real Postgres)", () => {
  it.each([
    { label: "creates no second effect after the newer run created the period", day: "2003-06-11", hasPeriod: false, isWinnerDone: true },
    { label: "leaves an existing period as the newer run updated it", day: "2003-06-12", hasPeriod: true, isWinnerDone: true },
    { label: "creates no period while the newer run is still working", day: "2003-06-13", hasPeriod: false, isWinnerDone: false },
    { label: "leaves an existing period unchanged while the newer run is still working", day: "2003-06-14", hasPeriod: true, isWinnerDone: false },
  ])("$label", async ({ day, hasPeriod, isWinnerDone }) => {
    const now = new Date(`${day}T01:50:00.000Z`);
    const journal = and(eq(jobs.name, SCHEDULED_RUN_PREFIX + JOB_NAME), eq(jobs.idempotencyKey, `${JOB_NAME}@${day}T01:45:00.000Z`));
    const readJournal = () => db.select().from(jobs).where(journal).orderBy(jobs.id);
    expect(await readJournal(), "the period must start empty").toEqual([]);
    vi.setSystemTime(now);

    const { householdId, budgetId, seed, spendInMay, read, clean } = fixture();
    const process = budgetService.processBudgetRollover.bind(budgetService);
    vi.spyOn(budgetService, "processBudgetRollover").mockImplementation(async (id, date) =>
      id === householdId ? process(id, date) : { created: 0, updated: 0, total: 0 });
    // Each run stops after reading its figures and before its transaction.
    const older = gate(), newer = gate(), gates = [older, newer];
    const persist = budgetRepository.persistBudgetPeriodRollovers.bind(budgetRepository);
    vi.spyOn(budgetRepository, "persistBudgetPeriodRollovers").mockImplementation(async (...args) => {
      await gates.shift()?.pause();
      return persist(...args);
    });
    const started: Promise<unknown>[] = [];
    try {
      await seed(hasPeriod);
      const baseline = await read();
      expect(baseline).toMatchObject({ periods: hasPeriod ? [{ rolloverIn: "0.00", version: 3 }] : [], audits: [] });

      const loser = Promise.resolve(post());
      started.push(loser);
      await older.reached(loser, "the older run");
      await spendInMay("50.00");
      const winner = runScheduledJob(rolloverJob, unlocked, now);
      started.push(winner);
      await newer.reached(winner, "the newer run");
      const finishWinner = async () => {
        newer.release();
        expect(await winner).toMatchObject({ status: "completed",
          summary: { processedHouseholds: 1, createdCount: hasPeriod ? 0 : 1, updatedCount: hasPeriod ? 1 : 0, failed: 0 } });
      };
      if (isWinnerDone) await finishWinner();
      const beforeLoser = await read();
      const journalBeforeLoser = await readJournal();
      if (!isWinnerDone) expect(beforeLoser).toEqual(baseline);

      older.release();
      const response = await loser;
      expect(response.status).toBe(isWinnerDone ? 200 : 500);
      // No summary: the run was refused at its write, not only when it reported its result.
      expect(response.body).toMatchObject({ success: isWinnerDone,
        jobs: [{ name: JOB_NAME, status: "failed", errorCode: "RUN_SUPERSEDED", summary: null, periodCompleted: isWinnerDone }] });
      expect(await read()).toEqual(beforeLoser);
      expect(await readJournal()).toEqual(journalBeforeLoser);

      if (!isWinnerDone) await finishWinner();
      const settled = await read();
      expect(settled.periods).toEqual([expect.objectContaining({ ...PERIOD, budgetId, currency: "ZMW", spentAmount: "0.00", rolloverIn: "400.00",
        budgetAmount: hasPeriod ? "1200.00" : "1000.00", version: hasPeriod ? 3 : 1 })]);
      expect(settled.audits).toEqual([expect.objectContaining({ userId: null, entityType: "budget_period", entityId: settled.periods[0].id,
        action: hasPeriod ? "UPDATE" : "CREATE",
        details: expect.objectContaining({ source: "budget_rollover", newValue: expect.objectContaining({ budgetId, rolloverIn: "400.00" }) }) })]);
      const journalSettled = await readJournal();
      expect(journalSettled.map((row) => [row.status, row.lastError]).sort()).toEqual([["completed", null], ["failed", "RUN_SUPERSEDED"]]);

      const replay = await post().expect(200);
      expect(replay.body).toMatchObject({ success: true, jobs: [{ name: JOB_NAME, status: "skipped", reason: "PERIOD_DONE" }] });
      expect(await read()).toEqual(settled);
      expect(await readJournal()).toEqual(journalSettled);
    } finally {
      older.release();
      newer.release();
      await Promise.allSettled(started);
      await db.delete(jobs).where(journal);
      await clean();
    }
  }, 60_000);
});
