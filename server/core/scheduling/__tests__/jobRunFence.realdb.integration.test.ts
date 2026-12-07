/**
 * OPS-013: the financial write fence against real Postgres. A newer run of a
 * period waits for a fenced write already in flight, and afterwards the
 * superseded run's next write is rejected.
 */
import { randomUUID } from "node:crypto";
import { like } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { jobs } from "@shared/schema";
import { db } from "../../../db";
import { assertJobRunCurrent, runUnderFence } from "../jobRunFence";
import { SCHEDULED_RUN_PREFIX, startJobRun, type ScheduledPeriod } from "../jobJournal";

const tag = randomUUID().slice(0, 8);
const NAME = `test.ops013-fence-inflight-${tag}`;
const SLOT = new Date("2026-11-17T01:00:00.000Z");
const HELD_OFF_MS = 300;

afterAll(async () => {
  await db.delete(jobs).where(like(jobs.name, `${SCHEDULED_RUN_PREFIX}${NAME}`));
});

it("makes a newer run of the period wait for a fenced write already in flight, then rejects the old run's next write", async () => {
  const period: ScheduledPeriod = { identity: `${NAME}@${SLOT.toISOString()}`, scheduledFor: SLOT };
  const oldRun = await startJobRun(NAME, period);
  expect(oldRun).toBeTruthy();
  const fence = { runId: oldRun!, isLeaseLost: () => false };
  let supersede: Promise<string | null> | undefined;
  let isSuperseded = false;

  await runUnderFence(fence, () => db.transaction(async (tx) => {
    await assertJobRunCurrent(tx);
    supersede = startJobRun(NAME, period).finally(() => { isSuperseded = true; });
    await new Promise((resolve) => setTimeout(resolve, HELD_OFF_MS));
    // The newer run is held off while this write is uncommitted.
    expect(isSuperseded).toBe(false);
  }));
  expect(await supersede).toBeTruthy();

  await expect(runUnderFence(fence, () => db.transaction((tx) => assertJobRunCurrent(tx))))
    .rejects.toMatchObject({ code: "RUN_SUPERSEDED" });
});
