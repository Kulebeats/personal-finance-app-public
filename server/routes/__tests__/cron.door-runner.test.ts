/**
 * The HTTP cron door runs each job through the scheduler's own runner
 * (`runScheduledJob`: advisory locks plus the job journal), never the work
 * directly, and refuses the jobs held back from the scheduler. So the door
 * cannot run a period twice or overlap the scheduler, and a held job is not
 * reachable through it.
 *
 * Unit: the runner is replaced by a spy, so each test chooses its outcome;
 * every piece of job work is a spy that must never be called by the route
 * itself. The real lock and journal are covered by
 * cron.door-journal.realdb.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { JobOutcomeUnknownError, type JobRunOutcome, type ScheduledJobDefinition } from "../../core/scheduling/scheduledJob";
import { SCHEDULED_JOB_SPECS } from "../../core/scheduling/jobCatalog";

const runner = vi.hoisted(() => ({ run: vi.fn() }));
const journal = vi.hoisted(() => ({ hasCompletedPeriod: vi.fn() }));
const work = vi.hoisted(() => ({
  processRecurringForAllHouseholds: vi.fn(), processBudgetRolloverForAllHouseholds: vi.fn(),
  processBudgetAlerts: vi.fn(), processRecurringReminders: vi.fn(), runDailySnapshots: vi.fn(),
  runGoalStatusRecalculation: vi.fn(), runGoalDeadlineReminders: vi.fn(), runWeeklyGoalReport: vi.fn(),
  updateFXRates: vi.fn(), updateSecurityPrices: vi.fn(), checkPriceAlerts: vi.fn(), checkStalePrices: vi.fn(),
  processTBillMaturities: vi.fn(), processDueInvestments: vi.fn(),
}));

vi.mock("../../core/scheduling/scheduledJob", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../core/scheduling/scheduledJob")>()),
  runScheduledJob: runner.run,
}));
vi.mock("../../core/scheduling/jobJournal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../core/scheduling/jobJournal")>()),
  hasCompletedPeriod: journal.hasCompletedPeriod,
}));
vi.mock("../../core/scheduling/jobRunners", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../core/scheduling/jobRunners")>();
  // Every scheduled runner becomes inert; the route must not call any of them itself.
  const inert = Object.fromEntries(Object.keys(actual).map((name) => [name, vi.fn()]));
  return {
    ...inert,
    processRecurringForAllHouseholds: work.processRecurringForAllHouseholds,
    processBudgetRolloverForAllHouseholds: work.processBudgetRolloverForAllHouseholds,
  };
});
vi.mock("../../core/scheduling/householdNoticeRunners", () => ({
  processBudgetAlerts: work.processBudgetAlerts, processRecurringReminders: work.processRecurringReminders,
}));
vi.mock("../../jobs/snapshotWorker", () => ({ runDailySnapshots: work.runDailySnapshots }));
vi.mock("../../jobs/goalStatusWorker", () => ({ runGoalStatusRecalculation: work.runGoalStatusRecalculation }));
vi.mock("../../jobs/goalReminderWorker", () => ({
  runGoalDeadlineReminders: work.runGoalDeadlineReminders, runWeeklyGoalReport: work.runWeeklyGoalReport,
}));
vi.mock("../../services/MarketDataService", () => ({
  marketDataService: { updateFXRates: work.updateFXRates, updateSecurityPrices: work.updateSecurityPrices },
}));
vi.mock("../../services/PriceAlertService", () => ({
  priceAlertService: { checkPriceAlerts: work.checkPriceAlerts, checkStalePrices: work.checkStalePrices },
}));
vi.mock("../../services/InvestmentAutomationService", () => ({
  investmentAutomationService: { processTBillMaturities: work.processTBillMaturities, processDueInvestments: work.processDueInvestments },
}));
vi.mock("../../middleware/rateLimit", () => ({ strictLimiter: (_req: Request, _res: Response, next: NextFunction) => next() }));

import cronRoutes from "../cron";

const SECRET = "synthetic-cron-door-secret";
const app = express();
app.use("/api/cron", cronRoutes);

const post = (route: string) => request(app).post(`/api/cron/${route}`).set("x-cron-secret", SECRET);
const lockKeyOf = (name: string) => SCHEDULED_JOB_SPECS.find((spec) => spec.name === name)?.lockKey;
const ranJobs = () => runner.run.mock.calls.map(([job]) => (job as ScheduledJobDefinition).name);
const completed: JobRunOutcome = { status: "completed", summary: { processed: 1 } };

/** Each door route and the catalogued jobs it runs, in order. */
const ROUTES: readonly (readonly [string, readonly string[]])[] = [
  ["snapshots", ["snapshots.daily"]],
  ["recurring", ["recurring.materialize"]],
  ["recurring-reminders", ["recurring.remind"]],
  ["budget-rollover", ["budget.rollover"]],
  ["budget-alerts", ["budget.alerts"]],
  ["goals-status", ["goals.status"]],
  ["goals-weekly", ["goals.weekly-report"]],
  ["goals-deadlines", ["goals.deadlines"]],
  ["investment-automation", ["investments.tbill-maturity", "investments.recurring-purchase"]],
];

/** Routes whose work is held back from the scheduler (jobCatalog.ts). */
const HELD_ROUTES = ["market-data"] as const;

function expectNoDirectWork(): void {
  for (const [name, spy] of Object.entries(work)) expect(spy, name).not.toHaveBeenCalled();
}

/** A Monday after every slot: each recovery window, daily and weekly, is open. */
const OPEN_WINDOWS = new Date("2026-11-23T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(OPEN_WINDOWS);
  vi.stubEnv("CRON_SECRET", SECRET);
  runner.run.mockResolvedValue(completed);
  journal.hasCompletedPeriod.mockResolvedValue(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  runner.run.mockReset();
  journal.hasCompletedPeriod.mockReset();
  for (const spy of Object.values(work)) spy.mockReset();
});

describe("the cron door runs catalogued jobs through the scheduler's runner", () => {
  it.each(ROUTES)("POST /api/cron/%s runs %j under its lock and journal", async (route, names) => {
    const response = await post(route).expect(200);

    expect(ranJobs()).toEqual(names);
    for (const [job] of runner.run.mock.calls) {
      const definition = job as ScheduledJobDefinition;
      expect(definition.lockKey, definition.name).toBe(lockKeyOf(definition.name));
      expect(typeof definition.run).toBe("function");
    }
    expect(response.body).toMatchObject({ success: true, jobs: names.map((name) => ({ name, status: "completed" })) });
    expectNoDirectWork();
  });

  it.each(["PERIOD_HELD", "JOB_BUSY"] as const)("answers 409 when the lock is held (%s), and runs nothing", async (reason) => {
    runner.run.mockResolvedValue({ status: "skipped", reason } satisfies JobRunOutcome);

    const response = await post("recurring").expect(409);

    expect(response.body).toMatchObject({ success: false, jobs: [{ name: "recurring.materialize", status: "skipped", reason }] });
    expectNoDirectWork();
  });

  it("answers 200 when the period already completed, without running it again", async () => {
    runner.run.mockResolvedValue({ status: "skipped", reason: "PERIOD_DONE" } satisfies JobRunOutcome);

    const response = await post("budget-alerts").expect(200);

    expect(response.body).toMatchObject({ success: true, jobs: [{ name: "budget.alerts", status: "skipped", reason: "PERIOD_DONE" }] });
    expectNoDirectWork();
  });

  it("answers 500 with the bounded code when the run failed", async () => {
    runner.run.mockResolvedValue({ status: "failed", errorCode: "PARTIAL_FAILURE", summary: { failed: 1 } } satisfies JobRunOutcome);

    const response = await post("snapshots").expect(500);

    expect(response.body).toMatchObject({ success: false, jobs: [{ name: "snapshots.daily", status: "failed", errorCode: "PARTIAL_FAILURE" }] });
  });

  it.each(["snapshots", "recurring-reminders", "goals-deadlines"])(
    "POST /api/cron/%s before today's slot answers 409 WINDOW_CLOSED and runs nothing", async (route) => {
      // 02:00 UTC: the latest slot is yesterday's, whose window closed at midnight.
      vi.setSystemTime(new Date("2026-11-24T02:00:00.000Z"));

      const response = await post(route).expect(409);

      expect(response.body).toMatchObject({ success: false, jobs: [{ status: "skipped", reason: "WINDOW_CLOSED" }] });
      expect(runner.run).not.toHaveBeenCalled();
      expectNoDirectWork();
    },
  );

  describe("a run fenced off by a newer run of its period (OPS-013)", () => {
    const superseded: JobRunOutcome = { status: "failed", errorCode: "RUN_SUPERSEDED", summary: { processed: 2 } };
    /** OPEN_WINDOWS is 12:00 on 23 Nov, so the snapshot period is that day's 03:00 slot. */
    const SNAPSHOT_PERIOD = "snapshots.daily@2026-11-23T03:00:00.000Z";

    it("answers 200 when the newer run completed the period, and still reports this run as superseded", async () => {
      runner.run.mockResolvedValue(superseded);
      journal.hasCompletedPeriod.mockResolvedValue(true);

      const response = await post("snapshots").expect(200);

      expect(journal.hasCompletedPeriod).toHaveBeenCalledWith("snapshots.daily", SNAPSHOT_PERIOD);
      expect(response.body).toMatchObject({ success: true,
        jobs: [{ name: "snapshots.daily", status: "failed", errorCode: "RUN_SUPERSEDED", periodCompleted: true }] });
    });

    it("asks about the period of the `now` it gave the runner, even when the run ends past the next slot", async () => {
      runner.run.mockImplementation(async () => {
        // The run outlasts the next day's 03:00 slot; re-reading the clock now would name that period.
        vi.setSystemTime(new Date("2026-11-24T04:00:00.000Z"));
        return superseded;
      });
      journal.hasCompletedPeriod.mockResolvedValue(true);

      await post("snapshots").expect(200);

      expect(runner.run).toHaveBeenCalledTimes(1);
      expect(runner.run.mock.calls[0][2]).toEqual(OPEN_WINDOWS);
      expect(journal.hasCompletedPeriod).toHaveBeenCalledWith("snapshots.daily", SNAPSHOT_PERIOD);
    });

    it("answers 500 when the period has no completed run", async () => {
      runner.run.mockResolvedValue(superseded);

      const response = await post("snapshots").expect(500);

      expect(journal.hasCompletedPeriod).toHaveBeenCalledWith("snapshots.daily", SNAPSHOT_PERIOD);
      expect(response.body).toMatchObject({ success: false,
        jobs: [{ name: "snapshots.daily", status: "failed", errorCode: "RUN_SUPERSEDED", periodCompleted: false }] });
    });

    it("answers 500 when the journal cannot say whether the period completed", async () => {
      runner.run.mockResolvedValue(superseded);
      journal.hasCompletedPeriod.mockRejectedValue(Object.assign(new Error("synthetic journal outage"), { code: "57P01" }));

      const response = await post("snapshots").expect(500);

      expect(response.body).toMatchObject({ success: false,
        jobs: [{ name: "snapshots.daily", status: "failed", errorCode: "RUN_SUPERSEDED" }] });
      expect(response.body.jobs[0].periodCompleted).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toContain("synthetic journal outage");
    });

    it("does not consult the journal for any other failure", async () => {
      runner.run.mockResolvedValue({ status: "failed", errorCode: "PARTIAL_FAILURE", summary: { failed: 1 } } satisfies JobRunOutcome);
      journal.hasCompletedPeriod.mockResolvedValue(true);

      await post("snapshots").expect(500);

      expect(journal.hasCompletedPeriod).not.toHaveBeenCalled();
    });
  });

  it("a runner error (lock or journal unavailable) is a 500, not a crash", async () => {
    runner.run.mockRejectedValue(Object.assign(new Error("synthetic journal outage"), { code: "57P01" }));

    const response = await post("budget-rollover").expect(500);

    expect(response.body).toMatchObject({ success: false,
      jobs: [{ name: "budget.rollover", status: "failed", errorCode: "JOB_RUNNER_UNAVAILABLE", summary: null }] });
    expect(JSON.stringify(response.body)).not.toContain("synthetic journal outage");
  });

  it("a runner error on one job still runs the route's next job, as the scheduler runs them independently", async () => {
    runner.run.mockRejectedValueOnce(Object.assign(new Error("synthetic lock outage"), { code: "57P01" }))
      .mockResolvedValueOnce(completed);

    const response = await post("investment-automation").expect(500);

    expect(ranJobs()).toEqual(["investments.tbill-maturity", "investments.recurring-purchase"]);
    expect(response.body).toMatchObject({ success: false, jobs: [
      { name: "investments.tbill-maturity", status: "failed", errorCode: "JOB_RUNNER_UNAVAILABLE", summary: null },
      { name: "investments.recurring-purchase", status: "completed" },
    ] });
  });

  it("a journal failure after the work ran answers JOB_OUTCOME_UNKNOWN, not that the job could not start", async () => {
    runner.run.mockRejectedValue(new JobOutcomeUnknownError("budget.rollover"));

    const response = await post("budget-rollover").expect(500);

    expect(response.body).toMatchObject({ success: false,
      jobs: [{ name: "budget.rollover", status: "failed", errorCode: "JOB_OUTCOME_UNKNOWN", summary: null }] });
    expect(JSON.stringify(response.body)).not.toContain("could not be started");
  });

  it("distinguishes a wrapped pre-run uniqueness violation from runner unavailability", async () => {
    runner.run.mockRejectedValueOnce(new Error("PRIVATE_SENTINEL", {
      cause: Object.assign(new Error("unique write refused"), { code: "23505", constraint: "synthetic_other_index" }),
    }));

    const response = await post("budget-rollover").expect(500);
    expect(response.body).toMatchObject({ success: false,
      jobs: [{ name: "budget.rollover", status: "failed", errorCode: "PG_23505", summary: null }] });
    expect(JSON.stringify(response.body)).not.toContain("PRIVATE_SENTINEL");
  });

  it("never waits for another period's job lock: the runner is asked for no wait, so a busy job answers 409 at once", async () => {
    await post("recurring").expect(200);

    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ name: "recurring.materialize" }), undefined,
      expect.any(Date), { jobLockWaitMs: 0 });
  });
});

describe("the cron door refuses jobs held back from the scheduler", () => {
  it.each(HELD_ROUTES)("POST /api/cron/%s answers 409 JOB_HELD and runs nothing", async (route) => {
    const response = await post(route).expect(409);

    expect(response.body).toMatchObject({ success: false, error: { code: "JOB_HELD" } });
    expect(runner.run).not.toHaveBeenCalled();
    expectNoDirectWork();
  });

  it("the scheduler's catalog has none of the held jobs, and leaves their lock keys 112 and 113 unused", () => {
    const names = SCHEDULED_JOB_SPECS.map((spec) => spec.name);
    for (const held of ["market.price-refresh", "market.price-alerts"]) expect(names).not.toContain(held);
    const keys = SCHEDULED_JOB_SPECS.map((spec) => spec.lockKey);
    for (const key of [112, 113]) expect(keys).not.toContain(key);
  });
});
