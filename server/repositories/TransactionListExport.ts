import { and, eq, sql } from "drizzle-orm";
import { accounts, householdMembers, transactions } from "@shared/schema";
import { db } from "../db";
import { can } from "../core/authz/capabilities";
import { ConflictError, ForbiddenError } from "../core/errors";
import { businessAuditService } from "../services/BusinessAuditService";
import { isPostgresError } from "../utils/postgresError";
import { transactionQueryRepository, type TransactionQueryRepository } from "./TransactionQueryRepository";
import type { TransactionWithNames } from "./TransactionRepository";

type ListFilters = NonNullable<Parameters<TransactionQueryRepository["findByHouseholdWithVisibility"]>[2]>;

/** PostgreSQL: a row read by this snapshot was changed before it could be locked. */
const CHANGED_SINCE_READ = "40001";

/**
 * Every transaction the member can see that the list filters match, as CSV.
 * The file and its audit row commit together, and the read is one snapshot, so
 * no row is missing or repeated. The audit row belongs to the member alone:
 * its count includes their private transactions.
 */
export async function readTransactionListExport(
  householdId: string,
  userId: string,
  filters: Omit<ListFilters, "limit" | "offset">,
  formatCsv: (rows: TransactionWithNames[]) => string,
): Promise<string> {
  try {
    return await db.transaction(async tx => {
      const [member] = await tx.select({ role: householdMembers.role }).from(householdMembers)
        .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, userId))).for("share");
      if (!member || !can(member.role, "financial.export")) throw new ForbiddenError("Financial export access required");

      const rows = await transactionQueryRepository.findByHouseholdWithVisibility(householdId, userId, filters, tx);
      // As the account export: hold the rows, then their accounts, so a change
      // to who may see them since the read stops the file.
      const hold = (ids: string[]) => sql`ANY(${sql.param(ids)}::uuid[])`;
      if (rows.length) {
        await tx.select({ id: transactions.id }).from(transactions)
          .where(sql`${transactions.id} = ${hold(rows.map(row => row.id))}`).orderBy(transactions.id).for("share");
        await tx.select({ id: accounts.id }).from(accounts)
          .where(sql`${accounts.id} = ${hold(Array.from(new Set(rows.map(row => row.accountId))))}`)
          .orderBy(accounts.id).for("share");
      }

      const csv = formatCsv(rows);
      await businessAuditService.log({ tx, householdId: null, userId, action: "PROCESS", entityType: "data_export", entityId: householdId,
        details: { exportType: "transaction_list", fileFormat: "csv", recordCount: rows.length } });
      return csv;
    }, { isolationLevel: "repeatable read" });
  } catch (error) {
    if (isPostgresError(error, CHANGED_SINCE_READ)) {
      throw new ConflictError("Transactions changed while the file was being prepared. Please export again.");
    }
    throw error;
  }
}
