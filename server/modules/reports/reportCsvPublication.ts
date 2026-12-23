import { and, eq, inArray } from "drizzle-orm";
import { accounts, auditLogs, dataExports, grzBondPayments, grzBonds, transactions } from "@shared/schema";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { businessAuditService } from "../../services/BusinessAuditService";
import { householdCalendarDate } from "@shared/household-calendar";
import { calendarClock, householdCalendarZone } from "../../services/householdCalendarToday";
import { ForbiddenError, HttpError, NotFoundError, ValidationError } from "../../core/errors";
import { CalculationError } from "../../core/calculations/errors";
import { TransactionReportDenominationUnavailable } from "../../repositories/reports/TransactionReportRepository";
import type { TransactionType } from "../../utils/withTransaction";
import { reportExportAudience, reportsExportService } from "./reports.export.service";
import { exportReportSchema, type ExportReportInput } from "./reports.validation";
import type { ReportScope } from "./reports.types";
import { withReportExportAuthority, type TransactionCsvSession } from "./reportExportAuthority";
import { transactionCsvColumns } from "./transactionCsvData";
import {
  assertCurrentExportIntent, assertReportExportVisibility, captureAggregateResult,
  readReportExportVisibilityRevision, ReportExportVisibilityConflict, type AggregateReportResult,
} from "./reportExportVisibility";

/** Lock the emitted sources after reading the candidate. Repeatable-read row
 * locks reject a source changed since that cut; the caller retries from fresh
 * authority. Bond/payment -> cash -> sorted accounts matches coupon settlement.
 */
export async function lockEmittedSources(tx: TransactionType, householdId: string, transactionIds: string[]) {
  const ids = Array.from(new Set(transactionIds)).sort();
  if (!ids.length) return;
  const sourceBonds = tx.select({ id: grzBondPayments.bondId }).from(grzBondPayments)
    .where(inArray(grzBondPayments.incomeTransactionId, ids));
  const bonds = await tx.select({ id: grzBonds.id, accountId: grzBonds.accountId }).from(grzBonds)
    .where(and(eq(grzBonds.householdId, householdId), inArray(grzBonds.id, sourceBonds))).orderBy(grzBonds.id).for("share");
  if (bonds.length) await tx.select({ id: grzBondPayments.id }).from(grzBondPayments)
    .where(and(inArray(grzBondPayments.bondId, bonds.map(row => row.id)), inArray(grzBondPayments.incomeTransactionId, ids)))
    .orderBy(grzBondPayments.id).for("share");
  const cash = await tx.select({ id: transactions.id, accountId: transactions.accountId }).from(transactions)
    .where(and(eq(transactions.householdId, householdId), inArray(transactions.id, ids))).orderBy(transactions.id).for("share");
  if (cash.length !== ids.length) throw new Error("Transaction export sources changed");
  const accountIds = Array.from(new Set([...cash.map(row => row.accountId), ...bonds.flatMap(row => row.accountId ? [row.accountId] : [])])).sort();
  const lockedAccounts = accountIds.length ? await tx.select({ id: accounts.id, deletedAt: accounts.deletedAt }).from(accounts)
    .where(and(eq(accounts.householdId, householdId), inArray(accounts.id, accountIds))).orderBy(accounts.id).for("share")
    : [];
  if (cash.some(row => !lockedAccounts.some(account => account.id === row.accountId && !account.deletedAt))) throw new ForbiddenError("Report sources unavailable");
  await tx.select({ id: auditLogs.id }).from(auditLogs).where(and(
    inArray(auditLogs.entityId, ids), eq(auditLogs.entityType, "transaction"), eq(auditLogs.action, "CREATE"),
  )).orderBy(auditLogs.id).for("share");
}

type StoredExport = typeof dataExports.$inferSelect;
type GeneratedCsv = Awaited<ReturnType<typeof reportsExportService.generateExportFile>>;

export type TransactionCsvSourceFailure = {
  sourceError: CalculationError | TransactionReportDenominationUnavailable;
  revision: string;
};

export async function readTransactionCsvCandidate(tx: TransactionType, actor: HouseholdContext, scope: ReportScope,
  input: ExportReportInput): Promise<GeneratedCsv | TransactionCsvSourceFailure> {
  try {
    return await reportsExportService.generateExportFile(actor.householdId, actor.userId, scope, input, tx);
  } catch (error) {
    if (!(error instanceof TransactionReportDenominationUnavailable)
      && !(error instanceof CalculationError && error.code === "MISSING_FX_RATE")) throw error;
    // Capture the revision from the same repeatable-read cut as the failed source read.
    return { sourceError: error, revision: await readReportExportVisibilityRevision(tx, actor.householdId) };
  }
}

class ReportCsvArtifactError extends HttpError {
  readonly statusCode = 400;

  constructor(readonly code: "INVALID_EXPORT" | "UNSUPPORTED_FORMAT", message: string) {
    super(message);
  }
}

/** Rebuild the creator's stored intent (or a legacy null one) for the current
 * grant. Enum errors include received values, so a malformed stored intent
 * yields one generic error without echoing any stored content.
 */
function storedExportInput(record: StoredExport, householdAllowed: boolean): { scope: ReportScope; input: ExportReportInput } {
  if (record.parameters !== null && (typeof record.parameters !== "object" || Array.isArray(record.parameters))) throw new ValidationError("Invalid stored export");
  const parameters = (record.parameters ?? {}) as Record<string, unknown>;
  const parsed = exportReportSchema.safeParse({ ...parameters,
    reportType: parameters.reportType ?? record.exportType, format: parameters.format ?? record.fileFormat,
    startDate: parameters.startDate ?? record.dateRangeStart, endDate: parameters.endDate ?? record.dateRangeEnd });
  if (!parsed.success) throw new ValidationError("Invalid stored export");
  const { scope: storedScope, ...input } = parsed.data;
  if (input.reportType !== record.exportType || input.format !== "csv") throw new ValidationError("Invalid report export");
  const scope = storedScope ?? (householdAllowed ? "household" : "mine");
  if (scope === "household" && !householdAllowed) throw new ForbiddenError("Report access unavailable");
  return { scope, input };
}

function logProcess(tx: TransactionType, actor: HouseholdContext, record: StoredExport, generated: GeneratedCsv, ipAddress?: string) {
  const isTransactions = record.exportType === "transactions";
  // Transaction exports keep their private (household-less) audit row.
  return businessAuditService.log({ tx, userId: actor.userId, householdId: isTransactions ? null : actor.householdId,
    action: "PROCESS", entityType: "data_export", entityId: record.id,
    details: { exportType: record.exportType, fileFormat: record.fileFormat,
      recordCount: isTransactions ? generated.transactionIds?.length ?? 0 : generated.recordCount,
      dateRangeStart: record.dateRangeStart, dateRangeEnd: record.dateRangeEnd, fileName: generated.fileName }, ipAddress });
}

/** Select and lock only an export visible under the current grant. */
async function lockVisibleExport(tx: TransactionType, actor: HouseholdContext, role: string, exportId: string) {
  const householdAllowed = role === "owner" || role === "admin";
  const [record] = await tx.select().from(dataExports).where(and(
    eq(dataExports.id, exportId), eq(dataExports.householdId, actor.householdId), reportExportAudience(actor.userId, householdAllowed),
  )).for("share");
  if (!record) throw new NotFoundError("Export not found");
  return { record, householdAllowed };
}

function assertPublishableExport(record: StoredExport): void {
  if (!record.dateRangeStart || !record.dateRangeEnd) throw new ReportCsvArtifactError("INVALID_EXPORT", "Missing date range");
  if (record.fileFormat !== "csv") throw new ReportCsvArtifactError("UNSUPPORTED_FORMAT", "CSV only for now");
  if (record.status !== "completed") throw new ValidationError("Export is not completed");
}

export async function readBudgetExportRecognitionDate(tx: TransactionType, householdId: string): Promise<string> {
  const timeZone = await householdCalendarZone(tx, householdId);
  return householdCalendarDate(calendarClock.now(), timeZone);
}

export async function assertBudgetExportRecognitionDate(tx: TransactionType, householdId: string, expected?: string): Promise<void> {
  if (expected !== undefined && await readBudgetExportRecognitionDate(tx, householdId) !== expected) {
    throw new ReportExportVisibilityConflict();
  }
}

type DownloadPlan =
  | { published: { content: string; fileName: string } }
  | { record: StoredExport; scope: ReportScope; input: ExportReportInput; revision: string;
    budgetRecognitionDate?: string; sourceError?: TransactionCsvSourceFailure["sourceError"] };

/** Every report type is published under the current `financial.export` grant,
 * and only after its mandatory PROCESS audit has committed: a failed audit or
 * a withdrawn grant releases no bytes. Transaction CSV reads, source locks and
 * the audit share one authority cut. A creator's transaction source error uses
 * a second cut to verify its visibility revision. The other report repositories
 * read through their own snapshots between two authority cuts so membership
 * writers can proceed during generation. The second cut rechecks the grant and
 * stored intent, and holds the captured visibility revision through commit.
 */
export async function generateAuthorizedReportCsv(actor: HouseholdContext, exportId: string, session: TransactionCsvSession, ipAddress?: string) {
  const plan = await withReportExportAuthority(actor, session, async (tx, role): Promise<DownloadPlan> => {
    const { record, householdAllowed } = await lockVisibleExport(tx, actor, role, exportId);
    assertPublishableExport(record);
    if (record.exportType !== "transactions") {
      const terms = storedExportInput(record, householdAllowed);
      const revision = await readReportExportVisibilityRevision(tx, actor.householdId);
      const budgetRecognitionDate = terms.input.reportType === "budget" ? await readBudgetExportRecognitionDate(tx, actor.householdId) : undefined;
      return { record, ...terms, revision, budgetRecognitionDate };
    }
    let generated: GeneratedCsv;
    if (record.userId !== actor.userId) {
      // A shared household grants no authority over another signer's saved
      // selection intent. No existing job has explicit shared provenance.
      // Do not evaluate (or validate/echo) its selectors against the caller's
      // cash: even a matching subset would reveal the creator's private query.
      generated = { content: transactionCsvColumns.join(",") + "\n", fileName: "transactions.csv", recordCount: 0, transactionIds: [] };
    } else {
      const { scope, input } = storedExportInput(record, householdAllowed);
      const candidate = await readTransactionCsvCandidate(tx, actor, scope, input);
      if ("sourceError" in candidate) return { record, scope, input, ...candidate };
      generated = candidate;
      await lockEmittedSources(tx, actor.householdId, generated.transactionIds ?? []);
    }
    await logProcess(tx, actor, record, generated, ipAddress);
    return { published: { content: generated.content, fileName: generated.fileName } };
  });
  if ("published" in plan) return plan.published;
  const candidate: AggregateReportResult<GeneratedCsv> = plan.sourceError
    ? { ok: false, error: plan.sourceError }
    : await captureAggregateResult(
      () => reportsExportService.generateExportFile(actor.householdId, actor.userId, plan.scope, plan.input,
        undefined, plan.budgetRecognitionDate),
    );
  await withReportExportAuthority(actor, session, async (tx, role) => {
    const { record, householdAllowed } = await lockVisibleExport(tx, actor, role, exportId);
    if (plan.scope === "household" && !householdAllowed) throw new ForbiddenError("Report access unavailable");
    // Validate the locked intent against the admitted one before interpreting
    // any changed parameters or releasing a report result or source error.
    if (record.status !== "completed") throw new ReportExportVisibilityConflict();
    assertCurrentExportIntent(plan.record, record);
    const { scope: currentScope } = storedExportInput(record, householdAllowed);
    if (currentScope !== plan.scope) throw new ReportExportVisibilityConflict();
    await assertReportExportVisibility(tx, actor.householdId, plan.revision);
    if (candidate.ok) await logProcess(tx, actor, record, candidate.value, ipAddress);
    await assertBudgetExportRecognitionDate(tx, actor.householdId, plan.budgetRecognitionDate);
  }, { aggregatePhase: "publication" });
  if (!candidate.ok) throw candidate.error;
  return { content: candidate.value.content, fileName: candidate.value.fileName };
}
