/**
 * Restore-pending mode (R19 restore-admission barrier).
 *
 * The first start on a restored database must not act on restored state before the operator has
 * checked it and replayed what happened after the backup was taken. Set RESTORE_PENDING=true for
 * that start. While it is set:
 * - startup skips the storage purge drain, the personal export worker, the scheduler and the
 *   outbox processor (server/startup.ts, schedulerConfig.ts), and the cron door is not mounted;
 * - every request except the health probes answers 503 RESTORE_PENDING before a session exists,
 *   so nobody can sign in and no session row is written (server/app.ts);
 * - readiness reports `restore_pending` with 503;
 * - the session store does not prune expired sessions on a timer.
 *
 * The operator lifts it by removing the variable and restarting, after the checks and the replay.
 * Only the exact value "true" turns it on; validateEnv refuses anything but "true" or "false", so a
 * typo cannot silently leave the barrier open.
 */
import type { NextFunction, Request, Response } from "express";

export type RestoreEnv = { readonly RESTORE_PENDING?: string; readonly [key: string]: unknown };

export const RESTORE_PENDING_CODE = "RESTORE_PENDING";
/** Seconds a client should wait before trying again; restores take minutes, not seconds. */
const RETRY_AFTER_SECONDS = 300;

export function isRestorePending(env: RestoreEnv = process.env): boolean {
  return env.RESTORE_PENDING === "true";
}

/** Mounted after the health probes and before sessions: refuse everything else while pending. */
export function restorePendingGate(_req: Request, res: Response, next: NextFunction): void {
  if (!isRestorePending()) {
    next();
    return;
  }
  res.status(503).set("Retry-After", String(RETRY_AFTER_SECONDS)).json({
    success: false,
    error: { code: RESTORE_PENDING_CODE, message: "The service is being restored. Please try again later." },
  });
}
