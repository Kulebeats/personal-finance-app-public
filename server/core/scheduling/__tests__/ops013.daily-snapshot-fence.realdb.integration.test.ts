import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  accountBalanceSnapshots, accountWorthCaptureDays, accountWorthCaptureGenerations,
  accountWorthCaptures, accounts, households, jobs, netWorthSnapshots,
} from "@shared/schema";
import { db } from "../../../db";
import { snapshotWorker } from "../../../jobs/snapshotWorker";
import { SCHEDULED_RUN_PREFIX } from "../jobJournal";
import { SCHEDULED_JOBS } from "../jobRegistry";
import {
  defaultJobRunDependencies, PARTIAL_FAILURE, runScheduledJob, RUN_SUPERSEDED,
  type JobRunDependencies, type JobRunOutcome, type ScheduledJobDefinition,
} from "../scheduledJob";

const { afterObservation } = vi.hoisted(() => ({
  afterObservation: vi.fn<(householdId: string, captureId: string) => Promise<void>>(),
}));
vi.mock("../../../jobs/accountCapture", async original => {
  const actual = await original<typeof import("../../../jobs/accountCapture")>();
  return {
    ...actual,
    async readNativeAccountCapture(...args: Parameters<typeof actual.readNativeAccountCapture>) {
      const capture = await actual.readNativeAccountCapture(...args);
      await afterObservation(capture.householdId, capture.captureId);
      return capture;
    },
  };
});
vi.mock("../../../config/redis", async original => ({
  ...await original<typeof import("../../../config/redis")>(), productionRedis: null, redis: null,
}));

const WAIT_MS = 10_000;
const TIMEOUT_MS = 50_000;
const BASELINE_AMOUNT = "120.00";
const NEXT_AMOUNT = "185.00";
const UNRATED_CURRENCY = "XUA"; // Other scheduled and report fixtures seed XTS rates.

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

// Only the contender's job lease is simulated. Takeover, journal writes, the
// original runner's lease and both household transactions use real Postgres.
const takeover: JobRunDependencies = {
  ...defaultJobRunDependencies,
  withLock: async (_request, work) => ({
    acquired: true, result: await work({ isLost: () => false, onRenewed: () => undefined }),
  }),
};

describe("OPS-013 same-period daily snapshot write fence", () => {
  it.each([
    { path: "full snapshot", currency: "ZMW" },
    { path: "missing-rate native-only snapshot", currency: UNRATED_CURRENCY },
  ])("prevents a superseded $path from changing any captured state", async ({ currency }) => {
    const registered = SCHEDULED_JOBS.find(job => job.name === "snapshots.daily");
    if (!registered) throw new Error("Daily snapshots are not registered");

    const householdId = randomUUID();
    const accountId = randomUUID();
    const job: ScheduledJobDefinition = {
      ...registered,
      name: "test.ops013-daily-snapshots-" + householdId,
      lockKey: 1_900_000_000 + Number.parseInt(householdId.slice(0, 6), 16),
    };
    const journalScope = eq(jobs.name, SCHEDULED_RUN_PREFIX + job.name);
    const journal = () => db.select().from(jobs).where(journalScope);
    const loserGate = deferred();
    const winnerGate = deferred();
    const observedIds: string[] = [];
    const pending: Promise<JobRunOutcome>[] = [];
    const captureHousehold = snapshotWorker.processHousehold.bind(snapshotWorker);

    const readCaptureState = async () => {
      const [aggregate, history, native, days, generations] = await Promise.all([
        db.select().from(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, householdId)),
        db.select().from(accountBalanceSnapshots).where(eq(accountBalanceSnapshots.accountId, accountId)),
        db.select().from(accountWorthCaptures).where(eq(accountWorthCaptures.householdId, householdId)),
        db.select().from(accountWorthCaptureDays).where(eq(accountWorthCaptureDays.householdId, householdId)),
        db.select().from(accountWorthCaptureGenerations)
          .where(inArray(accountWorthCaptureGenerations.captureId, observedIds))
          .orderBy(accountWorthCaptureGenerations.captureId),
      ]);
      return { aggregate, history, native, days, generations };
    };

    try {
      const clock = await db.execute<{ day: string }>(sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD') as day`);
      const day = clock.rows[0].day;
      const slot = new Date(day + "T12:00:00Z");
      const start = (definition: ScheduledJobDefinition, deps?: JobRunDependencies) => {
        const run = runScheduledJob(definition, deps, slot);
        pending.push(run);
        void run.catch(() => undefined);
        return run;
      };

      await db.insert(households).values({ id: householdId, name: "Synthetic daily snapshot", currency: "ZMW" });
      await db.insert(accounts).values({
        id: accountId, householdId, name: "Synthetic checking", type: "checking", balance: BASELINE_AMOUNT, currency: "ZMW",
      });
      afterObservation.mockImplementation(async (id, captureId) => { if (id === householdId) observedIds.push(captureId); });
      // A direct recapture is a real baseline, with no scheduled completion marker.
      expect(await captureHousehold(householdId)).toBe(true);
      const baseline = await readCaptureState();
      expect(baseline.aggregate).toMatchObject([{ netWorth: BASELINE_AMOUNT, date: day }]);
      expect(baseline.aggregate[0].provenance).not.toHaveProperty("scheduledCapture");
      expect(baseline.history).toMatchObject([{ balance: BASELINE_AMOUNT, date: day }]);
      expect(baseline.native).toHaveLength(1);
      expect(baseline.days).toHaveLength(1);
      expect(baseline.generations).toEqual([{ captureId: baseline.native[0].captureId }]);

      await db.update(accounts).set({ balance: NEXT_AMOUNT, currency }).where(eq(accounts.id, accountId));
      vi.spyOn(snapshotWorker, "processHousehold").mockImplementation(
        (...args) => args[0] === householdId ? captureHousehold(...args) : Promise.resolve(true),
      );

      let loserObserved = false;
      afterObservation.mockImplementation(async (id, captureId) => {
        if (id !== householdId) return;
        observedIds.push(captureId);
        if (loserObserved) return; // A serializable retry also records its proposed generation.
        loserObserved = true;
        await loserGate.wait;
      });
      const loser = start(job);
      await vi.waitFor(() => expect(loserObserved).toBe(true), { timeout: WAIT_MS });
      const [original] = await journal();
      expect(original).toMatchObject({ status: "running" });

      let winnerParked = false;
      const winner = start({
        ...job,
        async run(period) {
          winnerParked = true;
          await winnerGate.wait;
          return registered.run(period);
        },
      }, takeover);
      await vi.waitFor(() => expect(winnerParked).toBe(true), { timeout: WAIT_MS });
      expect(await journal()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: original.id, status: "failed", lastError: RUN_SUPERSEDED, result: null }),
        expect.objectContaining({ status: "running", idempotencyKey: original.idempotencyKey }),
      ]));

      loserGate.release();
      expect.soft(await loser).toEqual({ status: "failed", errorCode: RUN_SUPERSEDED, summary: null });
      // Check committed state while the winner still cannot take its household lock.
      expect(await readCaptureState()).toEqual(baseline);

      winnerGate.release();
      const outcome = await winner;
      const captured = await readCaptureState();
      expect(captured.native).toMatchObject([{
        evidence: { accounts: [{ accountId, sourceAmount: NEXT_AMOUNT, sourceCurrency: currency }] },
      }]);
      const captureId = captured.native[0].captureId;
      expect(captureId).not.toBe(baseline.native[0].captureId);
      expect(captured.generations).toHaveLength(2);
      expect(captured.generations).toContainEqual({ captureId });

      if (currency === UNRATED_CURRENCY) {
        // A current attempt still commits native facts when a rate really is missing.
        expect(outcome).toMatchObject({ status: "failed", errorCode: PARTIAL_FAILURE, summary: { failed: 1, busy: 0 } });
        expect(captured.aggregate).toEqual(baseline.aggregate);
        expect(captured.history).toEqual(baseline.history);
      } else {
        expect(outcome).toMatchObject({ status: "completed", summary: { failed: 0, busy: 0 } });
        expect(captured.aggregate).toMatchObject([{
          netWorth: NEXT_AMOUNT,
          provenance: { captureId, scheduledCapture: { job: "snapshots.daily", householdId, date: day, captureId } },
        }]);
        expect(captured.history).toMatchObject([{ balance: NEXT_AMOUNT, date: day }]);
        expect(await start(job)).toEqual({ status: "skipped", reason: "PERIOD_DONE" });
        expect(await readCaptureState()).toEqual(captured);
      }
    } finally {
      loserGate.release();
      winnerGate.release();
      await Promise.allSettled(pending);
      afterObservation.mockReset();
      vi.restoreAllMocks();
      await db.delete(jobs).where(journalScope);
      // Household deletion cascades its rows; spent opaque generation IDs are immutable.
      await db.delete(households).where(eq(households.id, householdId));
    }
  }, TIMEOUT_MS);
});
