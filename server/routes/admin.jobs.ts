import type { NextFunction, Request, Response } from "express";
import { success } from "../core/http";
import { SCHEDULED_JOBS } from "../core/scheduling/jobRegistry";
import { listScheduledJobStatus } from "../core/scheduling/jobJournal";
import { readOutboxHealth } from "../core/events/outboxHealth";
import { isProcessorRunning } from "../core/events/processor";
import { isSchedulerRunning } from "../scheduler";

/**
 * GET /api/admin/jobs — operator view of scheduled work (R14.3): whether this
 * process runs the scheduler, each job's cadence, and its last run and last
 * success from the run journal, plus the outbox, which the journal does not
 * cover. Mounted behind the admin router's system-role guard.
 */
export async function getScheduledJobs(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const [statuses, outbox] = await Promise.all([
      listScheduledJobStatus(SCHEDULED_JOBS.map((job) => job.name)), readOutboxHealth(),
    ]);
    success(res, {
      schedulerRunning: isSchedulerRunning(),
      jobs: SCHEDULED_JOBS.map((job, index) => ({ ...statuses[index], cron: job.cron, timezone: "UTC" })),
      outbox: { processorRunning: isProcessorRunning(), ...outbox },
    });
  } catch (error) {
    next(error);
  }
}
