/**
 * Personal-data export retention (R07.1, AH-08 P1-4; scheduled job
 * cleanup.personal-exports).
 *
 * - A ready export past PERSONAL_EXPORT_RETENTION_DAYS (counted from its
 *   publication, or from its creation for a legacy export without one) is retired in its own
 *   transaction: the row is locked and re-checked, marked `expired`, a DELETE
 *   audit row is written, and the file is removed inside the transaction, so a
 *   failed unlink rolls the row and the audit back for the next run.
 * - A file no ready personal export owns (an erasure whose post-commit removal
 *   failed, a crash after the write, a retired export) is removed once it is
 *   older than the grace period; a younger file may belong to an export being
 *   created right now. Eligibility is rechecked under the export row's lock, which
 *   a publication holds until it commits, so a replacement claim's staged or
 *   freshly published bytes are never removed; a queued or running export's files
 *   are left to its worker. No audit row: no live export owns such a file.
 *
 * Logs counts only, never ids or contents.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { dataExports } from "@shared/schema";
import { PERSONAL_EXPORT_TYPE } from "@shared/personal-data-export";
import { db } from "../../db";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";
import { businessAuditService } from "../../services/BusinessAuditService";
import { logger } from "../../utils/logger";
import { PERSONAL_EXPORT_RETENTION_DAYS, isPastExportRetention } from "./settings.privacy-export.service";
import { listPersonalExportFiles, removePersonalExportFile } from "./settings.privacy-export.files";
import { drainPersonalExportQueue } from "./settings.privacy-export.jobs";

const JOB = "personal-export-cleanup";
/** Files younger than this are never treated as orphans. */
const ORPHAN_GRACE_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
/** Upper bound on exports retired, and on files checked, per run; the rest wait for the next run. */
const BATCH_LIMIT = 500;

export type PersonalExportSweepSummary = {
  readonly expired: number;
  readonly orphansRemoved: number;
  readonly failed: number;
};

const isPastRetention = isPastExportRetention;
const isLivePersonalExport = and(eq(dataExports.exportType, PERSONAL_EXPORT_TYPE), eq(dataExports.status, "ready"));

/**
 * The one definition of "a row owns this export's files": a ready export owns its archive; a queued or
 * running one owns the bytes its worker stages (and resolves to ready or failed, after which a later
 * sweep cleans any leftover). The orphan candidate snapshot and the locked recheck both use it, so they
 * cannot disagree about what is owned. Failed and expired exports, and an erased one with no row, own nothing.
 */
const FILE_OWNING_STATUSES = ["ready", "queued", "running"] as const;
const ownsFiles = (status: string | null): boolean => FILE_OWNING_STATUSES.some(owned => owned === status);
const ownsExportFiles = and(eq(dataExports.exportType, PERSONAL_EXPORT_TYPE), inArray(dataExports.status, [...FILE_OWNING_STATUSES]));

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN";
}

/** The constructor name only (TypeError, Error, ...): enough to tell a defect from an outage, never a message. */
function errorClass(error: unknown): string {
  return error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error;
}

async function findExpired(): Promise<string[]> {
  const rows = await db.select({ id: dataExports.id }).from(dataExports)
    .where(and(isLivePersonalExport, isPastRetention))
    .orderBy(asc(dataExports.createdAt)).limit(BATCH_LIMIT);
  return rows.map(row => row.id);
}

/** Retire one export; false when another run or a deletion got there first. */
async function expireOne(tx: TransactionType, exportId: string): Promise<boolean> {
  const [row] = await tx.select({ userId: dataExports.userId }).from(dataExports)
    .where(and(eq(dataExports.id, exportId), isLivePersonalExport, isPastRetention)).for("update");
  if (!row) return false;
  await tx.update(dataExports).set({ status: "expired" }).where(eq(dataExports.id, exportId));
  await businessAuditService.log({
    tx, userId: row.userId, householdId: null, action: "DELETE", entityType: "data_export", entityId: exportId,
    details: { exportType: PERSONAL_EXPORT_TYPE, reason: "retention", retentionDays: PERSONAL_EXPORT_RETENTION_DAYS, job: JOB },
  });
  await removePersonalExportFile(exportId);
  return true;
}

/**
 * Remove one candidate's files if, under the export row's lock, nothing owns them.
 * The listing and the ready rows are only a snapshot: a worker (this process or
 * another instance) may have claimed the export since and be staging or publishing
 * bytes for it, and that publication holds this same row lock until it commits. So
 * eligibility is rechecked here, holding the lock across the removal, by the same
 * `ownsFiles` rule the candidate snapshot used.
 */
async function removeOrphanOne(tx: TransactionType, exportId: string): Promise<boolean> {
  const [row] = await tx.select({ status: dataExports.status }).from(dataExports)
    .where(and(eq(dataExports.id, exportId), eq(dataExports.exportType, PERSONAL_EXPORT_TYPE))).for("update");
  if (row && ownsFiles(row.status)) return false;
  await removePersonalExportFile(exportId);
  return true;
}

/**
 * Orphans whose removal failed in this process. They are retried only after every orphan not yet tried, so a
 * file that keeps failing (EACCES, a stuck handle) cannot use up each sweep's budget and starve later orphans.
 * A restart forgets the set, which only means those files are retried early.
 */
const failedOrphans = new Set<string>();

/**
 * Up to `batchLimit` export ids to try this sweep: files past the grace period that no row owns
 * (`ownsExportFiles`), oldest first (ties by id) so the order does not depend on directory order, walking
 * past owned exports in batch-sized chunks. Orphans not yet failed come first; earlier failures fill any
 * budget left over. Only a snapshot: each candidate is rechecked under its row lock before removal.
 */
async function findOrphanCandidates(batchLimit: number): Promise<string[]> {
  const cutoff = Date.now() - ORPHAN_GRACE_HOURS * HOUR_MS;
  const old = (await listPersonalExportFiles()).filter(file => file.modifiedAt.getTime() < cutoff)
    .sort((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || a.exportId.localeCompare(b.exportId))
    .map(file => file.exportId);
  const present = new Set(old);
  for (const exportId of failedOrphans) if (!present.has(exportId)) failedOrphans.delete(exportId);
  const untried: string[] = [];
  const retries: string[] = [];
  for (let start = 0; start < old.length && untried.length < batchLimit; start += batchLimit) {
    const chunk = old.slice(start, start + batchLimit);
    const owned = await db.select({ id: dataExports.id }).from(dataExports)
      .where(and(inArray(dataExports.id, chunk), ownsExportFiles));
    const ownedIds = new Set(owned.map(row => row.id.toLowerCase()));
    for (const exportId of chunk.filter(id => !ownedIds.has(id))) {
      (failedOrphans.has(exportId) ? retries : untried).push(exportId);
    }
  }
  return [...untried.slice(0, batchLimit), ...retries].slice(0, batchLimit);
}

/**
 * Forward progress: a sweep makes at most `batchLimit` attempts, and an attempt on an orphan not yet failed
 * ends in its removal or in moving it behind every untried orphan. So each sweep with untried orphans
 * retires `min(batchLimit, untried)` of them from the untried pool, whatever fails, and all N orphans have been
 * tried within ceil(N / batchLimit) sweeps; failed ones keep being retried with the leftover budget.
 */
async function removeOrphanFiles(batchLimit: number): Promise<{ removed: number; failed: number }> {
  const candidates = await findOrphanCandidates(batchLimit);
  let removed = 0;
  let failed = 0;
  for (const exportId of candidates) {
    try {
      if (await withTransaction(tx => removeOrphanOne(tx, exportId))) removed++;
      failedOrphans.delete(exportId);
    } catch (error) {
      failed++;
      failedOrphans.add(exportId);
      logger.error("Personal export sweep could not remove an orphan file", { job: JOB, errorCode: errorCode(error) });
    }
  }
  return { removed, failed };
}

/** Expire exports past retention, then remove files no ready export owns. `batchLimit` is for tests only. */
export async function sweepPersonalExports(
  { batchLimit = BATCH_LIMIT }: { readonly batchLimit?: number } = {},
): Promise<PersonalExportSweepSummary> {
  // Builds a restart or a crashed worker left behind (queued, or running past its claim). A failing drain
  // must not stop retention: expiry is the DPA obligation, so log the failure and carry on. It is still a
  // failure of this run: it is counted, so the scheduler records a partial failure, not a completed period.
  let drainFailed = 0;
  try {
    await drainPersonalExportQueue();
  } catch (error) {
    drainFailed = 1;
    logger.error("Personal export sweep could not drain the queue", { job: JOB, errorCode: errorCode(error), errorClass: errorClass(error) });
  }
  let expired = 0;
  let failed = drainFailed;
  for (const exportId of await findExpired()) {
    try {
      if (await withTransaction(tx => expireOne(tx, exportId))) expired++;
    } catch (error) {
      failed++;
      logger.error("Personal export sweep could not retire an export", { job: JOB, errorCode: errorCode(error) });
    }
  }
  const orphans = await removeOrphanFiles(batchLimit);
  const summary = { expired, orphansRemoved: orphans.removed, failed: failed + orphans.failed };
  logger.info("Personal export sweep completed", { job: JOB, ...summary });
  return summary;
}
