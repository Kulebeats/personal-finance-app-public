/**
 * Personal-data export retention (R07.1, AH-08 P1-4; scheduled job
 * cleanup.personal-exports).
 *
 * - A ready export past PERSONAL_EXPORT_RETENTION_DAYS (counted from its
 *   publication, or from its creation for a legacy export without one) is retired in its own
 *   transaction: the row is locked and re-checked, marked `expired`, a DELETE
 *   audit row is written, and the file is removed inside the transaction, so a
 *   failed unlink rolls the row and the audit back for the next run.
 * - A file no ready, queued or running personal export owns (an erasure whose post-commit removal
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
/**
 * Upper bound on exports retired and on orphan files attempted per run; the rest wait for a later run. The
 * orphan scan still reads every aged file's ownership, in ceil(N / OWNERSHIP_QUERY_CHUNK) queries for N aged files.
 */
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

/** Ids per ownership query (bounds the SQL parameter list; unrelated to the attempt budget). */
const OWNERSHIP_QUERY_CHUNK = 500;
const DAY_MS = 24 * HOUR_MS;

/**
 * The files to try this sweep: those past the grace period that no row owns (`ownsExportFiles`), oldest
 * first (ties by id) so the order does not depend on directory order, then a window of at most `batchLimit`
 * of them that starts at `(rotation * batchLimit) mod N` and wraps. Only a snapshot: each candidate is
 * rechecked under its row lock before removal.
 */
async function findOrphanCandidates(batchLimit: number, rotation: number): Promise<string[]> {
  const cutoff = Date.now() - ORPHAN_GRACE_HOURS * HOUR_MS;
  const old = (await listPersonalExportFiles()).filter(file => file.modifiedAt.getTime() < cutoff)
    .sort((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || a.exportId.localeCompare(b.exportId))
    .map(file => file.exportId);
  const orphans: string[] = [];
  for (let start = 0; start < old.length; start += OWNERSHIP_QUERY_CHUNK) {
    const chunk = old.slice(start, start + OWNERSHIP_QUERY_CHUNK);
    const owned = await db.select({ id: dataExports.id }).from(dataExports)
      .where(and(inArray(dataExports.id, chunk), ownsExportFiles));
    const ownedIds = new Set(owned.map(row => row.id.toLowerCase()));
    orphans.push(...chunk.filter(id => !ownedIds.has(id)));
  }
  if (orphans.length <= batchLimit) return orphans;
  // Reduced before multiplying, so a large rotation never leaves the safe-integer range; the result is in [0, N).
  const size = orphans.length;
  const offset = ((((rotation % size) * (batchLimit % size)) % size) + size) % size;
  return Array.from({ length: batchLimit }, (_, index) => orphans[(offset + index) % orphans.length]);
}

/**
 * Forward progress with no state kept anywhere. The scheduled job runs once a day, in whichever process the
 * scheduler or the cron route happens to be, so a fresh process must not retry the same failing files first:
 * the starting point is a pure function of the sweep's `rotation` (the UTC day number) and the sorted list,
 * never of memory. A sweep makes at most `batchLimit` attempts. The windows are contiguous only when the
 * rotation rises by exactly 1 from one sweep to the next, that is, on consecutive UTC days. Over consecutive
 * days on which the list of orphans does not change, the windows advance by `batchLimit` each, so
 * ceil(N / batchLimit) of them attempt every orphan, files that always fail included, and remove every one that
 * can be removed. A sweep that does change the list has removed at least one orphan, which can happen at most
 * once per removable file. So with R removable orphans, all are gone within R * ceil(N / batchLimit) consecutive
 * daily sweeps; files that keep failing stay and are retried as the window comes round again. Not covered:
 * orphans arriving as fast as they are removed; two sweeps in one UTC day, which try the same window; and
 * missed days or any regular stride in the rotation, which break the contiguity (with N = 1000 and
 * batchLimit = 500, sweeps on even days only always start at offset 0, so the second half is never reached).
 */
async function removeOrphanFiles(batchLimit: number, rotation: number): Promise<{ removed: number; failed: number }> {
  const candidates = await findOrphanCandidates(batchLimit, rotation);
  let removed = 0;
  let failed = 0;
  for (const exportId of candidates) {
    try {
      if (await withTransaction(tx => removeOrphanOne(tx, exportId))) removed++;
    } catch (error) {
      failed++;
      logger.error("Personal export sweep could not remove an orphan file", { job: JOB, errorCode: errorCode(error) });
    }
  }
  return { removed, failed };
}

/**
 * Expire exports past retention, then remove files no ready, queued or running export owns. `batchLimit` and
 * `rotation` (default: the UTC day number) are for tests and the cross-process witness only.
 */
export async function sweepPersonalExports(
  { batchLimit = BATCH_LIMIT, rotation = Math.floor(Date.now() / DAY_MS) }: { readonly batchLimit?: number; readonly rotation?: number } = {},
): Promise<PersonalExportSweepSummary> {
  // Rejected up front, before any work: a NaN, fractional or non-positive window would otherwise turn into
  // `undefined` ids counted as failures, or into an empty window that looks like a clean sweep.
  if (!Number.isSafeInteger(batchLimit) || batchLimit < 1) throw new RangeError("batchLimit must be an integer of at least 1");
  if (!Number.isSafeInteger(rotation)) throw new RangeError("rotation must be a safe integer");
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
  const orphans = await removeOrphanFiles(batchLimit, rotation);
  const summary = { expired, orphansRemoved: orphans.removed, failed: failed + orphans.failed };
  logger.info("Personal export sweep completed", { job: JOB, ...summary });
  return summary;
}
