import { and, eq } from "drizzle-orm";
import { householdMembers } from "@shared/schema";
import { can } from "../../core/authz/capabilities";
import { ConflictError, ForbiddenError } from "../../core/errors";
import { db } from "../../db";
import { getPostgresError } from "../../utils/postgresError";
import type { TransactionType } from "../../utils/withTransaction";
import {
  assertReportExportVisibility, captureAggregateResult, readReportExportVisibilityRevision,
  ReportExportVisibilityConflict,
} from "../reports/reportExportVisibility";
import type { RecapWeek } from "./recap-week";
import { weeklyRecapService } from "./weekly-recap.service";

type RecapPublication = { kind: "read" } | { kind: "generate"; audit: () => Promise<void> };
const PROJECTION_ATTEMPTS = 2;

async function readRecipientRole(
  tx: TransactionType, householdId: string, userId: string, publication: RecapPublication, lock: boolean,
) {
  const query = tx.select({ role: householdMembers.role }).from(householdMembers)
    .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId)));
  const [grant] = await (lock ? query.for("share") : query);
  if (!grant || !can(grant.role, "financial.read") || (publication.kind === "generate" && !can(grant.role, "financial.export"))) {
    throw new ForbiddenError("Weekly recap access denied");
  }
  return grant.role;
}

/** Revalidate both the body and any source error after the last assembly or audit await. */
export async function readPublishedRecap(
  householdId: string, userId: string, week: RecapWeek, publication: RecapPublication,
) {
  let auditAttempted = false;
  for (let attempt = 0; attempt < PROJECTION_ATTEMPTS; attempt++) {
    try {
      const admitted = await db.transaction(async tx => {
        const role = await readRecipientRole(tx, householdId, userId, publication, false);
        const revision = await readReportExportVisibilityRevision(tx, householdId);
        return { role, revision };
      }, { isolationLevel: "repeatable read", accessMode: "read only" });

      // The existing readers keep their snapshots. The outer revision detects
      // audience changes between or during those reads, including recurring sources.
      const candidate = await captureAggregateResult(
        () => weeklyRecapService.getRecap(householdId, userId, week.from, week.to),
      );
      if (candidate.ok && publication.kind === "generate" && !auditAttempted) {
        auditAttempted = true;
        await publication.audit();
      }

      await db.transaction(async tx => {
        const role = await readRecipientRole(tx, householdId, userId, publication, true);
        if (role !== admitted.role) throw new ReportExportVisibilityConflict();
        await assertReportExportVisibility(tx, householdId, admitted.revision);
      }, { isolationLevel: "read committed" });

      if (!candidate.ok) throw candidate.error;
      return candidate.value;
    } catch (error) {
      if (!(error instanceof ReportExportVisibilityConflict) && getPostgresError(error)?.code !== "40001") throw error;
    }
  }
  throw new ConflictError("Weekly recap sources changed. Retry the recap.");
}
