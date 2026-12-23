import { and, eq } from "drizzle-orm";
import { dataExports } from "@shared/schema";
import { db } from "../../db";
import { ForbiddenError, ValidationError } from "../../core/errors";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { businessAuditService } from "../../services/BusinessAuditService";
import type { TransactionType } from "../../utils/withTransaction";
import { reportsExportService, toExportItem } from "./reports.export.service";
import { validateDateRange, type ExportReportInput } from "./reports.validation";
import type { ReportsExportItem } from "@shared/reports";
import type { ReportScope } from "./reports.types";
import { withReportExportAuthority, type TransactionCsvSession } from "./reportExportAuthority";
import {
  assertBudgetExportRecognitionDate, lockEmittedSources, readBudgetExportRecognitionDate, readTransactionCsvCandidate,
  type TransactionCsvSourceFailure,
} from "./reportCsvPublication";
import {
  assertCurrentExportIntent, assertReportExportVisibility, captureAggregateResult,
  readReportExportVisibilityRevision, ReportExportVisibilityConflict, type AggregateReportResult,
} from "./reportExportVisibility";

/** Every report type requires the current `financial.export` grant. A pending
 * job retains the failed-build lifecycle. Both reservation and completion
 * require current authority; completion metadata and its mandatory audit share
 * the final transaction, so a failed audit leaves no completed export.
 */
export async function createAuthorizedReportExport(actor: HouseholdContext, session: TransactionCsvSession,
  scope: ReportScope, input: ExportReportInput, ipAddress?: string): Promise<ReportsExportItem> {
  validateDateRange(input.startDate, input.endDate);
  if (input.format !== "csv") throw new ValidationError("Invalid report export");
  const isTransactions = input.reportType === "transactions";
  const assertScope = (role: string) => {
    if (scope === "household" && role !== "owner" && role !== "admin") throw new ForbiddenError("Report access unavailable");
  };
  const { record, revision, budgetRecognitionDate } = await withReportExportAuthority(actor, session, async (tx, role) => {
    assertScope(role);
    const revision = isTransactions ? null : await readReportExportVisibilityRevision(tx, actor.householdId);
    const budgetRecognitionDate = input.reportType === "budget" ? await readBudgetExportRecognitionDate(tx, actor.householdId) : undefined;
    const [row] = await tx.insert(dataExports).values({ userId: actor.userId, householdId: actor.householdId,
      exportType: input.reportType, fileFormat: input.format, dateRangeStart: input.startDate, dateRangeEnd: input.endDate,
      parameters: { ...input, scope }, status: "pending" }).returning();
    if (!row) throw new Error("Failed to create export");
    return { record: row, revision, budgetRecognitionDate };
  }, { aggregatePhase: isTransactions ? undefined : "reservation" });
  const ownedExport = and(eq(dataExports.id, record.id), eq(dataExports.householdId, actor.householdId),
    eq(dataExports.userId, actor.userId));
  const pendingExport = and(ownedExport, eq(dataExports.status, "pending"));
  const lockCurrentExport = async (tx: TransactionType) => {
    const [current] = await tx.select().from(dataExports)
      .where(revision === null ? pendingExport : ownedExport).for("update");
    if (!current) throw new ForbiddenError("Report access unavailable");
    return current;
  };
  const markPendingExportFailed = async (tx: TransactionType) => {
    const [failed] = await tx.update(dataExports).set({ status: "failed" }).where(pendingExport)
      .returning({ status: dataExports.status });
    if (failed?.status !== "failed") throw new ReportExportVisibilityConflict();
  };
  let verifiedSourceError: unknown;
  try {
    // Aggregate repositories build in their own transactions between authority checks.
    const candidate = revision === null ? null : await captureAggregateResult(
      () => reportsExportService.generateExportFile(actor.householdId, actor.userId, scope, input, undefined, budgetRecognitionDate),
    );
    const result = await withReportExportAuthority(actor, session, async (tx, role):
      Promise<AggregateReportResult<ReportsExportItem> | TransactionCsvSourceFailure> => {
      assertScope(role);
      const current = await lockCurrentExport(tx);
      if (revision !== null) {
        if (current.status !== "pending") throw new ReportExportVisibilityConflict();
        assertCurrentExportIntent(record, current);
        await assertReportExportVisibility(tx, actor.householdId, revision);
      }
      if (candidate && !candidate.ok) {
        await markPendingExportFailed(tx);
        await assertBudgetExportRecognitionDate(tx, actor.householdId, budgetRecognitionDate);
        return candidate;
      }
      const generated = candidate ? candidate.value : await readTransactionCsvCandidate(tx, actor, scope, input);
      if ("sourceError" in generated) return generated;
      if (isTransactions) await lockEmittedSources(tx, actor.householdId, generated.transactionIds ?? []);
      const recordCount = isTransactions ? generated.transactionIds?.length : generated.recordCount;
      if (recordCount === undefined) throw new Error("Missing export record count");
      const [completed] = await tx.update(dataExports).set({ status: "completed", recordCount,
        fileUrl: `/api/reports/exports/${record.id}?download=true` }).where(eq(dataExports.id, record.id)).returning();
      if (!completed) throw new Error("Failed to complete export");
      // Transaction exports keep their private (household-less) audit row.
      await businessAuditService.log({ tx, userId: actor.userId, householdId: isTransactions ? null : actor.householdId,
        action: "CREATE", entityType: "data_export", entityId: record.id,
        details: { reportType: input.reportType, fileFormat: input.format, scope, dateRangeStart: input.startDate,
          dateRangeEnd: input.endDate, recordCount, fileName: generated.fileName }, ipAddress });
      await assertBudgetExportRecognitionDate(tx, actor.householdId, budgetRecognitionDate);
      return { ok: true, value: toExportItem(completed, actor.userId) };
    }, { aggregatePhase: revision === null ? undefined : "publication" });
    if ("sourceError" in result) {
      await withReportExportAuthority(actor, session, async (tx, role) => {
        assertScope(role);
        const current = await lockCurrentExport(tx);
        assertCurrentExportIntent(record, current);
        await assertReportExportVisibility(tx, actor.householdId, result.revision);
        await markPendingExportFailed(tx);
      }, { aggregatePhase: "publication" });
      verifiedSourceError = result.sourceError;
    } else {
      if (result.ok) return result.value;
      verifiedSourceError = result.error;
    }
  } catch (error) {
    await db.update(dataExports).set({ status: "failed" }).where(pendingExport);
    throw error;
  }
  // The verified failure is already committed, so it needs no cleanup write.
  throw verifiedSourceError;
}
