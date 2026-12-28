import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { auditLogs, grzTBills } from "@shared/schema";
import { db } from "../../db";

/** Remove fixture-only system audits while their bill IDs can still be resolved. */
export async function deleteFixtureTBills(householdIds: string[]) {
  const bills = db.select({ id: grzTBills.id }).from(grzTBills)
    .where(inArray(grzTBills.householdId, householdIds));
  await db.delete(auditLogs).where(and(
    eq(auditLogs.entityType, "grz_tbill"), eq(auditLogs.action, "PROCESS"),
    isNull(auditLogs.householdId), isNull(auditLogs.userId),
    eq(sql<string>`${auditLogs.details}->>'trigger'`, "tbill_maturity"),
    inArray(auditLogs.entityId, bills),
  ));
  await db.delete(grzTBills).where(inArray(grzTBills.householdId, householdIds));
}
