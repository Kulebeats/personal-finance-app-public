/**
 * Personal-data export worker (R07.1, AH-08): the durable job behind
 * POST /privacy/export.
 *
 * States on `data_exports.status`: queued -> running -> ready | failed (the
 * retention sweep later makes ready -> expired). A worker claims one queued row
 * with an atomic UPDATE ... FOR UPDATE SKIP LOCKED, so any number of workers
 * (this process, another instance, the boot drain, the daily sweep) cannot own
 * the same claim.
 *
 * Ownership. Every claim stamps a fresh `claimToken` (and `claimedAt`, and
 * counts `attempts`) in the row's `parameters`. Building, publishing, retrying
 * and failing all require status `running` AND the claimant's own token, taken
 * under the row lock, so a worker whose claim was reclaimed (it stalled past
 * the stale window) can neither publish nor settle the later attempt. A running
 * row whose claim is older than the stale window belongs to a worker that died:
 * it is requeued or failed once its attempts are used. A timer wakes the
 * worker at the next claim expiry or storage retry, including after restart.
 *
 * Files. The build stages bytes under a name only its claim owns, publishes by
 * an atomic rename as the last step before commit, and, when the outcome of the
 * commit is unknown, reconciles under the export row's lock (the lock the
 * publication holds until it commits) against the row's id, token and checksum
 * before it removes anything: a committed archive is never deleted by cleanup,
 * the shared final path is touched only while this claim still owns the row, and
 * another claim's staged bytes are never touched.
 *
 * Lock order matches the erasure (household membership, then the users row,
 * then the export row), so a competing erasure can never deadlock with a build:
 * the reads hold no lock, and the three locks are taken in that order only once
 * the file is built. The requester must be un-erased when the work is queued
 * (service) and again here, under the users lock.
 *
 * A build that fails ends \`failed\` with a stable reason code and an audit row;
 * the code never carries a path or a message. Access changes can retry within
 * the normal claim budget. Archive I/O failures get three additional claims
 * with a stored backoff. The private-storage rule is enforced by the file writers.
 */
import { createHash } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { dataExports, users } from "@shared/schema";
import { PERSONAL_EXPORT_TYPE } from "@shared/personal-data-export";
import { db } from "../../db";
import { ConflictError } from "../../core/errors";
import { getPostgresError } from "../../utils/postgresError";
import { businessAuditService } from "../../services/BusinessAuditService";
import { logger } from "../../utils/logger";
import type { TransactionType } from "../../utils/withTransaction";
import { asStorageWriteFailure, ExportStorageWriteError, personalExportStorageProblem } from "./settings.privacy-export.storage";
import { collectPersonalData, ExportSubjectErasedError, PERSONAL_EXPORT_VERSION } from "./settings.privacy-export.data";
import {
  ExportStorageUnavailableError, publishStagedPersonalExportFile, readPersonalExportFile, removePublishedPersonalExportFile,
  removeStagedPersonalExportFile, stagePersonalExportFile,
} from "./settings.privacy-export.files";
import { ArchiveLimitError } from "./settings.privacy-export.archive";
import { readManifest, type PersonalExportManifest } from "./settings.privacy-export.recheck";
import {
  FILE_FORMAT, confirmMembership, packageExport, personalExportDownloadUrl, readMembership,
} from "./settings.privacy-export.service";

/** Base claim budget for access changes and stale recovery, before any storage retries. */
export const PERSONAL_EXPORT_MAX_ATTEMPTS = 3;
/** A running row claimed longer ago than this has no live worker. */
export const PERSONAL_EXPORT_STALE_CLAIM_MS = 15 * 60 * 1000;
const RECHECK_SLACK_MS = 1000;
const STORAGE_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

type FailureReason =
  | "storage_unavailable" | "too_large" | "access_changed" | "requester_erased" | "attempts_exhausted" | "internal";
export interface ClaimedExport {
  id: string;
  userId: string;
  requestedHouseholdId: string | null;
  attempts: number;
  storageRetries: number;
  /** This claim's ownership token; every transition of the row requires it. */
  token: string;
}
/** `lost`: the row is gone (erased) or another claim owns it now; nothing was written. */
export type BuildOutcome = "built" | "lost";

let autoStart = true;
let staleClaimMs = PERSONAL_EXPORT_STALE_CLAIM_MS;
let recheck: { timer: NodeJS.Timeout; dueAt: number } | undefined;
const kicked = new Set<Promise<void>>();

/** Tests turn the request-time kick off to observe the queued state. */
export function setPersonalExportAutoStart(enabled: boolean): void {
  autoStart = enabled;
  if (!enabled && recheck) {
    clearTimeout(recheck.timer);
    recheck = undefined;
  }
}

/** Tests shorten the stale window; pass nothing to restore the default. */
export function setPersonalExportStaleClaimMs(ms: number = PERSONAL_EXPORT_STALE_CLAIM_MS): void {
  staleClaimMs = ms;
}

function reasonOf(error: unknown): FailureReason {
  if (error instanceof ExportStorageUnavailableError) return "storage_unavailable";
  if (error instanceof ArchiveLimitError) return "too_large";
  if (error instanceof ExportSubjectErasedError) return "requester_erased";
  if (error instanceof ConflictError || getPostgresError(error)?.code === "40001") return "access_changed";
  return "internal";
}

const ownsClaim = (claim: ClaimedExport): SQL | undefined => and(
  eq(dataExports.id, claim.id), eq(dataExports.exportType, PERSONAL_EXPORT_TYPE), eq(dataExports.status, "running"),
  sql`${dataExports.parameters}->>'claimToken' = ${claim.token}`,
);

/**
 * Audit and mark a row failed under the row lock. With a claim, only that claim's
 * running row; without one (stale recovery), any running row. False when it did not apply.
 */
async function failExport(tx: TransactionType, exportId: string, reason: FailureReason, claim?: ClaimedExport): Promise<boolean> {
  const [row] = await tx.select({ userId: dataExports.userId }).from(dataExports)
    .where(claim ? ownsClaim(claim) : and(eq(dataExports.id, exportId), eq(dataExports.status, "running"))).for("update");
  if (!row) return false;
  await tx.update(dataExports).set({
    status: "failed", parameters: sql`${dataExports.parameters} || ${JSON.stringify({ failure: reason })}::jsonb`,
  }).where(eq(dataExports.id, exportId));
  await businessAuditService.log({
    tx, userId: row.userId, householdId: null, action: "UPDATE", entityType: "data_export", entityId: exportId,
    details: { event: "failed", exportType: PERSONAL_EXPORT_TYPE, reason },
  });
  return true;
}

const claimedAt = sql`(${dataExports.parameters}->>'claimedAt')::timestamptz`;
const storageRetryAt = sql`(${dataExports.parameters}->>'storageRetryAt')::timestamptz`;
const storageRetries = sql<number>`coalesce((${dataExports.parameters}->>'storageRetries')::int, 0)`;
const staleSql = () => sql`coalesce(${claimedAt}, '-infinity'::timestamptz)
  < now() - (${staleClaimMs}::float8 * interval '1 millisecond')`;

function canRetryClaim(claim: Pick<ClaimedExport, "attempts" | "storageRetries">): boolean {
  return claim.attempts < PERSONAL_EXPORT_MAX_ATTEMPTS + claim.storageRetries;
}

/** Requeue running rows whose worker died; fail those out of attempts. */
async function recoverStaleClaims(): Promise<void> {
  await db.transaction(async (tx) => {
    const stale = await tx.select({
      id: dataExports.id,
      attempts: sql<number>`coalesce((${dataExports.parameters}->>'attempts')::int, 0)`,
      storageRetries,
    }).from(dataExports).where(and(
      eq(dataExports.exportType, PERSONAL_EXPORT_TYPE), eq(dataExports.status, "running"), staleSql(),
    )).for("update", { skipLocked: true });
    for (const row of stale) {
      if (!canRetryClaim(row)) await failExport(tx, row.id, "attempts_exhausted");
      else await tx.update(dataExports).set({ status: "queued" }).where(eq(dataExports.id, row.id));
    }
  });
}

/** Atomically take the oldest queued export under a fresh claim token; null when there is none. */
export async function claimNextPersonalExport(): Promise<ClaimedExport | null> {
  const result = await db.execute<{ id: string; user_id: string; requested: string | null; attempts: number; storage_retries: number; token: string }>(sql`
    UPDATE data_exports SET status = 'running',
      parameters = (parameters - 'storageRetryAt') || jsonb_build_object(
        'claimedAt', to_jsonb(now()), 'claimToken', gen_random_uuid()::text,
        'attempts', coalesce((parameters->>'attempts')::int, 0) + 1)
    WHERE id = (
      SELECT id FROM data_exports WHERE export_type = ${PERSONAL_EXPORT_TYPE} AND status = 'queued'
        AND coalesce(${storageRetryAt}, '-infinity'::timestamptz) <= now()
      ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING id, user_id, parameters->>'requestedHouseholdId' AS requested,
      (parameters->>'attempts')::int AS attempts, ${storageRetries} AS storage_retries, parameters->>'claimToken' AS token`);
  const row = result.rows[0];
  return row
    ? { id: row.id, userId: row.user_id, requestedHouseholdId: row.requested,
      attempts: row.attempts, storageRetries: row.storage_retries, token: row.token }
    : null;
}

/** The checksum of the final file, or null when it is absent or unreadable. */
async function finalFileSha256(exportId: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readPersonalExportFile(exportId, FILE_FORMAT)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * After a build that threw, settle what the outcome of its commit actually was,
 * under the export row's lock so it cannot interleave with a publication.
 * Committed (the row is ready under this claim's token and checksum): keep the
 * archive and report success. Another ready row: touch nothing. Otherwise
 * nothing committed: this attempt's own staged bytes are removed, and the final
 * path too, but only while this claim still owns the row (or the row is gone)
 * and the file carries this attempt's checksum. A failure to remove propagates
 * to "unknown", leaving the files for the orphan sweep.
 */
export async function reconcileAfterError(claim: ClaimedExport, sha256: string): Promise<"committed" | "uncommitted" | "unknown"> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.select({ status: dataExports.status, parameters: dataExports.parameters }).from(dataExports)
        .where(eq(dataExports.id, claim.id)).for("update");
      const token = (row?.parameters as { claimToken?: unknown } | null | undefined)?.claimToken;
      if (row?.status === "ready") {
        return readManifest(row.parameters)?.sha256 === sha256 && token === claim.token ? "committed" : "unknown";
      }
      await removeStagedPersonalExportFile(claim.id, claim.token);
      const stillOwned = !row || (row.status === "running" && token === claim.token);
      if (!stillOwned) return "unknown";
      if (await finalFileSha256(claim.id) === sha256) await removePublishedPersonalExportFile(claim.id, FILE_FORMAT);
      return "uncommitted";
    });
  } catch (cleanupError) {
    logger.error("Personal export cleanup could not be reconciled; files left for the orphan sweep", { exportId: claim.id },
      cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)));
    return "unknown";
  }
}

/**
 * Build the claimed export under one snapshot and finish its row, audit and
 * file together. Reads take no lock; membership, the users row and the export
 * row are then locked in the erasure's order.
 */
export async function buildClaimedExport(claim: ClaimedExport): Promise<BuildOutcome> {
  const problem = await personalExportStorageProblem();
  if (problem) {
    logger.error("Personal export refused: storage unavailable", { exportId: claim.id, problem });
    throw new ExportStorageUnavailableError();
  }
  let sha256 = "";
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select({ id: dataExports.id }).from(dataExports).where(ownsClaim(claim));
      if (!current) return "lost";
      const actor = await readMembership(tx, claim.userId, claim.requestedHouseholdId ?? undefined, false);
      const { document, sections, sources } = await collectPersonalData(tx, claim.userId, actor);
      const bytes = packageExport(document);
      sha256 = createHash("sha256").update(bytes).digest("hex");
      await confirmMembership(tx, actor, claim.userId, claim.requestedHouseholdId ?? undefined);
      const [subject] = await tx.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, claim.userId)).for("share");
      if (!subject || subject.erasedAt) throw new ExportSubjectErasedError();
      const [owned] = await tx.select({ id: dataExports.id }).from(dataExports).where(ownsClaim(claim)).for("update");
      if (!owned) return "lost";
      const manifest: PersonalExportManifest & { attempts: number; claimToken: string } = {
        kind: PERSONAL_EXPORT_TYPE, version: PERSONAL_EXPORT_VERSION, householdId: actor?.householdId ?? null,
        sha256, sizeBytes: bytes.length, sections, ...sources, attempts: claim.attempts, claimToken: claim.token,
      };
      const recordCount = Object.values(sections).reduce((sum, count) => sum + (count ?? 0), 0);
      await tx.update(dataExports).set({
        status: "ready", fileFormat: FILE_FORMAT, fileUrl: personalExportDownloadUrl(claim.id), recordCount,
        parameters: manifest,
      }).where(eq(dataExports.id, claim.id));
      await businessAuditService.log({
        tx, userId: claim.userId, householdId: null, action: "UPDATE", entityType: "data_export", entityId: claim.id,
        details: { event: "completed", exportType: PERSONAL_EXPORT_TYPE, fileFormat: FILE_FORMAT,
          sourceHouseholdId: manifest.householdId, recordCount, sections, sha256, sizeBytes: manifest.sizeBytes },
      });
      try {
        await stagePersonalExportFile(claim.id, claim.token, bytes);
        await publishStagedPersonalExportFile(claim.id, claim.token, FILE_FORMAT);
      } catch (error) {
        throw asStorageWriteFailure(error);
      }
      // Retention counts from publication, so a job that waited in the queue is not published already expired.
      // The stamp is written only now that the archive is atomically in place, and still under this claim's
      // row lock (taken above), so it commits together with the ready status.
      await tx.update(dataExports).set({
        parameters: sql`${dataExports.parameters} || jsonb_build_object('publishedAt', to_jsonb(clock_timestamp()))`,
      }).where(eq(dataExports.id, claim.id));
      return "built";
    }, { isolationLevel: "repeatable read" });
  } catch (error) {
    // Bytes only exist once a checksum does; reconcile with the row before removing any of them.
    if (sha256 && await reconcileAfterError(claim, sha256) === "committed") return "built";
    throw error;
  }
}

export async function settleFailedBuild(claim: ClaimedExport, error: unknown): Promise<void> {
  const reason = reasonOf(error);
  logger.error("Personal export build failed", { exportId: claim.id, reason, attempt: claim.attempts },
    error instanceof Error ? error : new Error(String(error)));
  const storageDelay = error instanceof ExportStorageWriteError ? STORAGE_RETRY_DELAYS_MS[claim.storageRetries] : undefined;
  await db.transaction(async (tx) => {
    if (storageDelay !== undefined) {
      await tx.update(dataExports).set({
        status: "queued",
        parameters: sql`${dataExports.parameters} || jsonb_build_object(
          'storageRetries', ${claim.storageRetries + 1}::int,
          'storageRetryAt', to_jsonb(clock_timestamp() + (${storageDelay}::int * interval '1 millisecond')))`,
      }).where(ownsClaim(claim));
    } else if (reason === "access_changed" && canRetryClaim(claim)) {
      await tx.update(dataExports).set({ status: "queued" }).where(ownsClaim(claim));
    } else {
      await failExport(tx, claim.id, reason, claim);
    }
  });
}

/** Wake at the earliest stale claim or eligible storage retry. */
async function scheduleQueueRecheck(): Promise<void> {
  if (!autoStart) return;
  const [next] = await db.select({
    delayMs: sql<number | null>`least(
      extract(epoch from ((min(${claimedAt}) filter (where ${dataExports.status} = 'running')) - now()))
        * 1000 + ${staleClaimMs + RECHECK_SLACK_MS},
      extract(epoch from ((min(${storageRetryAt}) filter (where ${dataExports.status} = 'queued')) - now())) * 1000
    )`,
  }).from(dataExports).where(eq(dataExports.exportType, PERSONAL_EXPORT_TYPE));
  if (!autoStart || next?.delayMs == null) return;
  const delayMs = Number(next.delayMs);
  // A due row may be temporarily locked by another process.
  const delay = delayMs <= 0 ? RECHECK_SLACK_MS : Math.ceil(delayMs);
  const dueAt = Date.now() + delay;
  // Overlapping drains may see different queue snapshots. Keep an earlier wakeup.
  if (recheck && recheck.dueAt <= dueAt) return;
  if (recheck) clearTimeout(recheck.timer);
  const timer = setTimeout(() => { recheck = undefined; startPersonalExportWorker(); }, delay);
  timer.unref();
  recheck = { timer, dueAt };
}

/** Drain eligible jobs, then schedule a wakeup for work that is still waiting. */
async function drainOnce(): Promise<void> {
  await recoverStaleClaims();
  for (let claim = await claimNextPersonalExport(); claim; claim = await claimNextPersonalExport()) {
    try {
      await buildClaimedExport(claim);
    } catch (error) {
      try {
        await settleFailedBuild(claim, error);
      } catch (settleError) {
        // The row stays running; the stale-claim recovery picks it up.
        logger.error("Personal export failure could not be recorded", { exportId: claim.id },
          settleError instanceof Error ? settleError : new Error(String(settleError)));
      }
    }
  }
  await scheduleQueueRecheck();
}

/** Drain the queue and wait for any drain this process already started. */
export async function drainPersonalExportQueue(): Promise<void> {
  await drainOnce();
  await Promise.allSettled([...kicked]);
}

/** Start a background drain after a request commits; its errors are logged, never raised to the caller. */
export function startPersonalExportWorker(): void {
  if (!autoStart) return;
  const run: Promise<void> = drainOnce()
    .catch((error: unknown) => {
      logger.error("Personal export worker failed", {}, error instanceof Error ? error : new Error(String(error)));
    })
    .finally(() => { kicked.delete(run); });
  kicked.add(run);
}
