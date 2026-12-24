/**
 * Personal-data export service (R07.1, AH-08; DPA right of access).
 *
 * Request: records a `queued` `data_exports` row and its CREATE audit row in one
 * transaction (the household asked from is kept in `parameters`); the worker in
 * settings.privacy-export.jobs.ts builds the file: one REPEATABLE READ snapshot,
 * the manifest (`parameters`: version, household, sha256, size, section counts,
 * source ids) and a completion audit row in the same transaction, the file
 * written as the last step before commit. Since version 2 (A-27) the file is one
 * ZIP holding the JSON document and a CSV per section; an archive the format
 * cannot hold fails the job before anything is written.
 *
  * The row and its audit rows carry no household id (the household is in the
 * manifest), so household owners and admins never see a member's personal
 * export through the household-scoped report exports.
 *
 * Download: only the requester's own ready, unexpired, intact export, and only
 * while they can still read its household and each captured source
 * (settings.privacy-export.recheck.ts). A version 1 JSON export still downloads
 * as JSON. The egress audit row is written before any byte is released; no
 * audit, no bytes.
 */
import { randomUUID, createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { dataExports, householdMembers, users } from "@shared/schema";
import { db } from "../../db";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";
import { ConflictError, HttpError, NotFoundError, UnauthorizedError } from "../../core/errors";
import { assertPersonalExportStorage } from "./settings.privacy-export.storage";
import { can } from "../../core/authz/capabilities";
import { businessAuditService } from "../../services/BusinessAuditService";
import { logger } from "../../utils/logger";
import type { HouseholdContext } from "../../middleware/householdGuard";
import {
  PERSONAL_EXPORT_JSON_ENTRY, PERSONAL_EXPORT_TYPE, type PersonalExportItem, type PersonalExportStatus,
} from "@shared/personal-data-export";
import {
  isPersonalExportFileFormat, readPersonalExportFile, type PersonalExportFileFormat,
} from "./settings.privacy-export.files";
import { ArchiveLimitError, buildStoredZip, isOutOfMemoryBuild } from "./settings.privacy-export.archive";
import { buildCsvEntries } from "./settings.privacy-export.csv";
import {
  areLedgerSourcesStillReadable, isStillReadable, readManifest, type HouseholdRole, type PersonalExportManifest,
} from "./settings.privacy-export.recheck";

export const FILE_FORMAT: PersonalExportFileFormat = "zip";
const CONTENT_TYPES: Record<PersonalExportFileFormat, string> = {
  zip: "application/zip",
  json: "application/json; charset=utf-8",
};
/** Days a ready export stays downloadable. */
export const PERSONAL_EXPORT_RETENTION_DAYS = 7;

/**
 * The instant the retention period counts from. A job built by the worker records
 * `publishedAt` in its manifest when it becomes ready, so a worker that runs late
 * (the request sat queued) still publishes a file that can be downloaded for the
 * full period. An export without it (a legacy ready export, written synchronously
 * with its row) counts from its creation, exactly as before.
 */
export const exportExpiryBasis = sql`coalesce((${dataExports.parameters}->>'publishedAt')::timestamptz, ${dataExports.createdAt}::timestamptz)`;
/** True once the retention period has passed (the basis above plus PERSONAL_EXPORT_RETENTION_DAYS). */
export const isPastExportRetention = sql`${exportExpiryBasis} <= now() - make_interval(days => ${PERSONAL_EXPORT_RETENTION_DAYS})`;

export class ExportExpiredError extends HttpError {
  readonly statusCode = 410;
  readonly code = "EXPORT_EXPIRED";
  constructor() { super("This export has expired. Request a new one."); }
}

export class ExportNotReadyError extends HttpError {
  readonly statusCode = 409;
  readonly code = "EXPORT_NOT_READY";
  constructor() { super("This export is still being prepared. Try again shortly."); }
}

export function personalExportDownloadUrl(exportId: string): string {
  return `/api/settings/privacy/exports/${exportId}/download`;
}

const listColumns = {
  id: dataExports.id, status: dataExports.status, fileFormat: dataExports.fileFormat,
  recordCount: dataExports.recordCount, parameters: dataExports.parameters,
  // Computed in SQL so the column's time zone handling never shifts expiry.
  createdAt: sql<string | null>`to_char(${dataExports.createdAt}::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
  expiresAt: sql<string | null>`to_char((${exportExpiryBasis} + make_interval(days => ${PERSONAL_EXPORT_RETENTION_DAYS})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
  isExpired: sql<boolean>`${isPastExportRetention}`,
};
type ExportRow = { id: string; status: string | null; fileFormat: string; recordCount: number | null;
  parameters: unknown; createdAt: string | null; expiresAt: string | null; isExpired: boolean };

function statusOf(row: ExportRow, manifest: PersonalExportManifest | null): PersonalExportStatus {
  if (row.status === "queued" || row.status === "running") return row.status;
  // Retired by the retention sweep (its file is gone).
  if (row.status === "expired") return "expired";
  if (row.status !== "ready" || !manifest || !isPersonalExportFileFormat(row.fileFormat)) return "failed";
  if (row.isExpired) return "expired";
  return "ready";
}

function toItem(
  row: ExportRow, manifest: PersonalExportManifest | null, status = statusOf(row, manifest),
): PersonalExportItem {
  return {
    id: row.id, status, fileFormat: row.fileFormat, createdAt: row.createdAt, expiresAt: row.expiresAt,
    sizeBytes: manifest?.sizeBytes ?? null, recordCount: row.recordCount, sections: manifest?.sections ?? null,
    downloadUrl: status === "ready" ? personalExportDownloadUrl(row.id) : null,
  };
}

/** Households whose financial data the user can currently read, with the role they read it as. */
async function readableHouseholds(tx: TransactionType, userId: string, lock: boolean): Promise<Map<string, HouseholdRole>> {
  const query = tx.select({ householdId: householdMembers.householdId, role: householdMembers.role })
    .from(householdMembers).where(eq(householdMembers.userId, userId));
  const memberships = lock ? await query.for("share") : await query;
  return new Map(memberships.filter(m => m.householdId && can(m.role, "financial.read")).map(m => [m.householdId!, m.role]));
}

/** The requester's membership in the snapshot; `lock` holds it FOR SHARE until commit. */
export async function readMembership(
  tx: TransactionType, userId: string, householdId: string | undefined, lock: boolean,
): Promise<HouseholdContext | null> {
  if (!householdId) return null;
  const query = tx.select({ role: householdMembers.role }).from(householdMembers)
    .where(and(eq(householdMembers.userId, userId), eq(householdMembers.householdId, householdId)));
  const [membership] = lock ? await query.for("share") : await query;
  return membership ? { userId, householdId, role: membership.role } : null;
}

export const ACCESS_CHANGED = "Your household access or data changed while the export was being prepared. Request it again.";

/**
 * Lock the membership the export was read under, just before it is recorded.
 * Under REPEATABLE READ a membership changed since the snapshot fails the lock
 * (40001, mapped to 409 by the caller, as is any other serialization failure
 * of this transaction); any other difference is refused too.
 */
export async function confirmMembership(tx: TransactionType, read: HouseholdContext | null, userId: string, householdId?: string): Promise<void> {
  const locked = await readMembership(tx, userId, householdId, true);
  if (locked?.role !== read?.role) throw new ConflictError(ACCESS_CHANGED);
}

/** JSON and CSV in memory, then the ZIP; a build too large for memory is the same 413 as one too large for ZIP. */
export function packageExport(document: Parameters<typeof buildCsvEntries>[0]): Buffer {
  try {
    return buildStoredZip([
      { name: PERSONAL_EXPORT_JSON_ENTRY, data: Buffer.from(JSON.stringify(document, null, 2), "utf8") },
      ...buildCsvEntries(document),
    ]);
  } catch (error) {
    if (isOutOfMemoryBuild(error)) throw new ArchiveLimitError("the data is too large to build in memory");
    throw error;
  }
}

/**
 * Record a queued export and its request audit row in one transaction; the
 * worker (settings.privacy-export.jobs.ts) builds the file. The household the
 * export was asked from is kept in the row so the worker re-reads membership
 * when it runs: an export is always built from what the requester can see then.
 */
export async function requestPersonalExport(input: {
  userId: string;
  householdId?: string;
  ipAddress?: string;
}): Promise<PersonalExportItem> {
  await assertPersonalExportStorage();
  const exportId = randomUUID();
  return db.transaction(async (tx) => {
    // Serialize requests and erasure on the same user row without blocking the worker's audit FK.
    const [subject] = await tx.select({ erasedAt: users.erasedAt }).from(users)
      .where(eq(users.id, input.userId)).for("no key update");
    if (!subject || subject.erasedAt) throw new UnauthorizedError("Your account is no longer available");
    // Read after acquiring the lock so a concurrent request's committed export is visible.
    const [active] = await tx.select({ id: dataExports.id }).from(dataExports).where(and(
      eq(dataExports.userId, input.userId), eq(dataExports.exportType, PERSONAL_EXPORT_TYPE),
      inArray(dataExports.status, ["queued", "running"]),
    )).limit(1);
    if (active) throw new ConflictError("A personal data export is already being prepared. Try again when it finishes.");
    await tx.insert(dataExports).values({
      id: exportId, userId: input.userId, householdId: null, exportType: PERSONAL_EXPORT_TYPE, fileFormat: FILE_FORMAT,
      fileUrl: null, recordCount: null, status: "queued",
      parameters: { kind: PERSONAL_EXPORT_TYPE, requestedHouseholdId: input.householdId ?? null, attempts: 0 },
    });
    // Private (household-less) audit; the data and its counts are audited when the worker finishes.
    await businessAuditService.log({
      tx, userId: input.userId, householdId: null, action: "CREATE", entityType: "data_export", entityId: exportId,
      details: { event: "requested", exportType: PERSONAL_EXPORT_TYPE, fileFormat: FILE_FORMAT, sourceHouseholdId: input.householdId ?? null },
      ipAddress: input.ipAddress,
    });
    const [row] = await tx.select(listColumns).from(dataExports).where(eq(dataExports.id, exportId));
    return toItem(row, null);
  }, { isolationLevel: "read committed" });
}

export async function listPersonalExports(userId: string): Promise<PersonalExportItem[]> {
  return db.transaction(async (tx) => {
    const rows = await tx.select(listColumns).from(dataExports)
      .where(and(eq(dataExports.userId, userId), eq(dataExports.exportType, PERSONAL_EXPORT_TYPE)))
      .orderBy(desc(dataExports.createdAt), desc(dataExports.id));
    let readable: ReadonlyMap<string, HouseholdRole> | undefined;
    const items: PersonalExportItem[] = [];
    for (const row of rows) {
      const manifest = readManifest(row.parameters);
      let status = statusOf(row, manifest);
      if (status === "ready" && manifest?.householdId) {
        readable ??= await readableHouseholds(tx, userId, false);
        if (!await isStillReadable(tx, userId, manifest, readable)) status = "revoked";
      }
      items.push(toItem(row, manifest, status));
    }
    return items;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readIntactFile(exportId: string, format: PersonalExportFileFormat, sha256: string): Promise<Buffer> {
  let bytes: Buffer;
  try {
    bytes = await readPersonalExportFile(exportId, format);
  } catch (error) {
    logger.error("Personal export file unreadable", { exportId }, error instanceof Error ? error : new Error(String(error)));
    throw new NotFoundError("Export not found");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    logger.error("Personal export file failed its checksum", { exportId });
    throw new NotFoundError("Export not found");
  }
  return bytes;
}

/**
 * The file bytes for the requester's own ready, unexpired, intact export, only
 * while they can still read its household. Writes the egress audit row first;
 * if it fails, nothing is returned.
 *
 * The file is read holding no lock. Before auditing, household exports recheck
 * membership and ledger sources under share locks. Account-only exports lock
 * and recheck the live subject and owned artifact through the audit commit.
 */
export async function releasePersonalExport(
  userId: string,
  exportId: string,
  ipAddress?: string,
): Promise<{ bytes: Buffer; fileName: string; contentType: string }> {
  return withTransaction(async (tx) => {
    const ownedExport = and(
      eq(dataExports.id, exportId), eq(dataExports.userId, userId), eq(dataExports.exportType, PERSONAL_EXPORT_TYPE),
    );
    const [row] = await tx.select(listColumns).from(dataExports).where(ownedExport);
    if (row && (row.status === "queued" || row.status === "running")) throw new ExportNotReadyError();
    const manifest = row ? readManifest(row.parameters) : null;
    if (!row || !manifest) throw new NotFoundError("Export not found");
    const status = statusOf(row, manifest);
    if (status === "expired") throw new ExportExpiredError();
    if (status !== "ready" || !isPersonalExportFileFormat(row.fileFormat)) throw new NotFoundError("Export not found");
    const format = row.fileFormat;
    if (manifest.householdId &&
        !await isStillReadable(tx, userId, manifest, await readableHouseholds(tx, userId, false))) {
      throw new NotFoundError("Export not found");
    }
    const bytes = await readIntactFile(exportId, format, manifest.sha256);
    if (manifest.householdId === null) {
      // Match erasure: lock the subject before taking the export-row lock.
      const [subject] = await tx.select({ erasedAt: users.erasedAt }).from(users)
        .where(eq(users.id, userId)).for("share");
      if (!subject || subject.erasedAt) throw new NotFoundError("Export not found");

      const [current] = await tx.select({
        ...listColumns,
        isExpired: sql<boolean>`${exportExpiryBasis} <= clock_timestamp() - make_interval(days => ${PERSONAL_EXPORT_RETENTION_DAYS})`,
      }).from(dataExports).where(ownedExport).for("share");
      const currentManifest = current ? readManifest(current.parameters) : null;
      if (!current || !currentManifest || currentManifest.householdId !== null ||
          current.fileFormat !== format || currentManifest.sha256 !== manifest.sha256) {
        throw new NotFoundError("Export not found");
      }
      const currentStatus = statusOf(current, currentManifest);
      if (currentStatus === "expired") throw new ExportExpiredError();
      if (currentStatus !== "ready") throw new NotFoundError("Export not found");
    } else if (manifest.householdId &&
        !await areLedgerSourcesStillReadable(tx, userId, manifest, await readableHouseholds(tx, userId, true))) {
      throw new NotFoundError("Export not found");
    }
    await businessAuditService.log({
      tx, userId, householdId: null, action: "PROCESS", entityType: "data_export", entityId: exportId,
      details: { event: "download", exportType: PERSONAL_EXPORT_TYPE, sourceHouseholdId: manifest.householdId,
        sha256: manifest.sha256, sizeBytes: bytes.length },
      ipAddress,
    });
    return { bytes, fileName: `personal-data-export-${exportId}.${format}`, contentType: CONTENT_TYPES[format] };
  });
}
