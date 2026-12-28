/**
 * OPS-013: the financial write fence against real Postgres. A newer run of the
 * same period, or of the next one, blocks on the journal row a fenced write is holding, proceeds once that
 * write ends, and afterwards the superseded run's next write is rejected.
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { jobs } from "@shared/schema";
import { db, pool } from "../../../db";
import { assertJobRunCurrent, runUnderFence } from "../jobRunFence";
import { SCHEDULED_RUN_PREFIX, startJobRun, type ScheduledPeriod } from "../jobJournal";

const tag = randomUUID().slice(0, 8);
const NAME = `test.ops013-fence-inflight-${tag}`;
const SLOT = new Date("2026-11-17T01:00:00.000Z");
const NEXT_SLOT = new Date("2026-11-18T01:00:00.000Z");
const periodAt = (slot: Date): ScheduledPeriod => ({ identity: `${NAME}@${slot.toISOString()}`, scheduledFor: slot });
const BLOCK_DEADLINE_MS = 5000;
const POLL_MS = 20;

afterAll(async () => {
  await db.delete(jobs).where(eq(jobs.name, `${SCHEDULED_RUN_PREFIX}${NAME}`));
});

/** Whether a backend is waiting on a lock that `writerPid` holds. */
async function isBlockedBy(writerPid: number): Promise<boolean> {
  const { rows: [witness] } = await pool.query<{ blocked: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))
    ) AS blocked`, [writerPid]);
  return witness.blocked;
}

/** The contender's settlement, captured the moment it starts so a failure is never unhandled. */
type Contender = { readonly runId: string | null; readonly error?: unknown };

it.each([
  ["the same period", SLOT],
  ["the next period", NEXT_SLOT],
])("blocks a newer run of %s on a fenced write already in flight, then rejects the old run's next write", async (_label, newerSlot) => {
  const period = periodAt(SLOT);
  const oldRun = await startJobRun(NAME, period);
  expect(oldRun).toBeTruthy();
  const fence = { runId: oldRun!, isLeaseLost: () => false };
  let contender: Promise<Contender> | undefined;
  let isContenderSettled = false;
  let sawBlock = false;

  try {
    await runUnderFence(fence, () => db.transaction(async (tx) => {
      const { rows: [backend] } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await assertJobRunCurrent(tx);
      contender = startJobRun(NAME, periodAt(newerSlot))
        .then((runId): Contender => ({ runId }), (error: unknown): Contender => ({ runId: null, error }))
        .finally(() => { isContenderSettled = true; });
      // Observe the newer run's backend waiting on the lock this write holds, not a fixed delay.
      const deadline = Date.now() + BLOCK_DEADLINE_MS;
      while (!sawBlock && Date.now() < deadline) {
        sawBlock = await isBlockedBy(backend.pid);
        if (!sawBlock) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      expect(sawBlock, "the newer run waited on the in-flight write's journal row lock").toBe(true);
      expect(isContenderSettled).toBe(false);
    }));
  } finally {
    // Drain after the writer has committed or rolled back, never while it holds the row, so the
    // contender cannot finish after teardown or reject unobserved, whichever assertion ended the test.
    await contender;
  }

  // Released: the newer run now makes progress and takes the period.
  expect(await contender).toMatchObject({ runId: expect.any(String) });
  expect(isContenderSettled).toBe(true);
  await expect(runUnderFence(fence, () => db.transaction((tx) => assertJobRunCurrent(tx))))
    .rejects.toMatchObject({ code: "RUN_SUPERSEDED" });
});
