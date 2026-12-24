import { expect } from "vitest";
import type { auditLogs } from "@shared/schema";

export const SIP_PENDING_OCCURRENCE_EVENT = "sip_occurrence_materialized_v1";

type Audit = typeof auditLogs.$inferSelect;
type Occurrence = { planId: string; originalDueDate: string; householdId: string | null };

export function pendingSipAudits(rows: Audit[]) {
  return rows.filter(({ action, entityType, details }) => action === "PROCESS" && entityType === "recurring_investment"
    && typeof details === "object" && details !== null && "event" in details && details.event === SIP_PENDING_OCCURRENCE_EVENT);
}

export function expectPendingSipAuditDelta(before: Audit[], after: Audit[], occurrences: Occurrence[]) {
  const priorIds = new Set(before.map(row => row.id));
  expect(after.filter(row => priorIds.has(row.id))).toEqual(before);
  const added = after.filter(row => !priorIds.has(row.id));
  expect(added).toHaveLength(occurrences.length);
  expect(added.map(({ action, entityType, entityId, userId, householdId, ipAddress, details }) =>
    ({ action, entityType, entityId, userId, householdId, ipAddress, details }))).toEqual(
    expect.arrayContaining(occurrences.map(occurrence => ({
      action: "PROCESS",
      entityType: "recurring_investment",
      entityId: occurrence.planId,
      userId: null,
      householdId: occurrence.householdId,
      ipAddress: null,
      details: { event: SIP_PENDING_OCCURRENCE_EVENT, originalDueDate: occurrence.originalDueDate },
    }))),
  );
}
