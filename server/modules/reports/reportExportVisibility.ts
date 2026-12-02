import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import type { dataExports } from "@shared/schema";
import { ConflictError } from "../../core/errors";
import { getPostgresError } from "../../utils/postgresError";
import type { TransactionType } from "../../utils/withTransaction";

export class ReportExportVisibilityConflict extends ConflictError {
  constructor() {
    super("Report sources changed. Retry the export.");
  }
}

type ExportIntent = Pick<typeof dataExports.$inferSelect,
  "userId" | "exportType" | "fileFormat" | "dateRangeStart" | "dateRangeEnd" | "parameters">;

export function assertCurrentExportIntent(expected: ExportIntent, current: ExportIntent): void {
  if (expected.userId !== current.userId || expected.exportType !== current.exportType
    || expected.fileFormat !== current.fileFormat || expected.dateRangeStart !== current.dateRangeStart
    || expected.dateRangeEnd !== current.dateRangeEnd || !isDeepStrictEqual(expected.parameters, current.parameters)) {
    throw new ReportExportVisibilityConflict();
  }
}

export type AggregateReportResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Both a rendered report and an error from its sources need a publication check. */
export async function captureAggregateResult<T>(build: () => Promise<T>): Promise<AggregateReportResult<T>> {
  try {
    return { ok: true, value: await build() };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function readReportExportVisibilityRevision(tx: TransactionType, householdId: string,
  holdForPublication = false): Promise<string> {
  const { rows } = await tx.execute<{ revision: string | null }>(sql`
    SELECT public.read_report_export_visibility_revision(
      ${householdId}::uuid, ${holdForPublication}::boolean
    )::text AS revision
  `).catch((error: unknown) => {
    const code = getPostgresError(error)?.code;
    if (holdForPublication && code === "55P03") throw new ReportExportVisibilityConflict();
    if (code === "40001") throw error; // The authority transaction may retry its snapshot.
    throw new Error("Could not verify report export visibility", { cause: error });
  });
  const revision = rows[0]?.revision;
  if (rows.length !== 1 || typeof revision !== "string" || revision.match(/^(?:0|[1-9][0-9]*)$/)?.[0] !== revision) {
    throw new ReportExportVisibilityConflict();
  }
  return revision;
}

/** The SQL function holds the revision row through publication commit. */
export async function assertReportExportVisibility(tx: TransactionType, householdId: string, expected: string): Promise<void> {
  const current = await readReportExportVisibilityRevision(tx, householdId, true);
  if (current !== expected) throw new ReportExportVisibilityConflict();
}
