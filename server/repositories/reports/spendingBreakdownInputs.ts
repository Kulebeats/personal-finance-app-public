import { eq, sql, type SQL } from "drizzle-orm";
import { households, transactions, transactionSplits } from "@shared/schema";
import { db } from "../../db";
import { ForbiddenError, HttpError } from "../../core/errors";
import { protectedCouponCashDescription } from "../../services/grz/couponCashDescription";
import type { TransactionType } from "../../utils/withTransaction";
import { readAccountActor } from "../AccountReadAudience";
import type { SpendingBreakdownSnapshot } from "./types";

export class SpendingDenominationUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "FINANCIAL_DATA_UNAVAILABLE";

  constructor(message = "Required currency information is unavailable for this spending breakdown.") {
    super(message);
  }
}

/** Read current authority and the saved reporting currency with the report rows. */
export function withSpendingBreakdownSnapshot<T>(
  householdId: string,
  userId: string | undefined,
  scope: "household" | "mine",
  requireSavedCurrency: boolean,
  read: (snapshot: SpendingBreakdownSnapshot) => Promise<T>,
): Promise<T> {
  if (!userId) throw new ForbiddenError("Report access unavailable");
  return db.transaction(async (tx) => {
    const { role } = await readAccountActor(tx, householdId, userId, "financial.read");
    if (scope === "household" && role !== "owner" && role !== "admin") {
      throw new ForbiddenError("Household scope requires admin or owner role");
    }
    const [row] = await tx.select({ currency: households.currency }).from(households)
      .where(eq(households.id, householdId)).limit(1);
    const savedCurrency = row?.currency;
    if (requireSavedCurrency && (!savedCurrency || !/^[A-Za-z]{3}$/.test(savedCurrency))) {
      throw new SpendingDenominationUnavailable();
    }
    // Ordinary spending reports retain their display default for legacy households.
    return read({ tx, currency: savedCurrency?.trim().toUpperCase() || "USD" });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function effectiveSpendingEntries(merchantScoped: boolean): SQL {
  // Keep withheld coupon cash in the anonymous bucket even when a split assigns a merchant.
  const merchant = sql`COALESCE(s.merchant_id, ${transactions.merchantId})`;
  const visibleMerchant = merchantScoped
    ? sql`CASE WHEN ${protectedCouponCashDescription()} THEN NULL ELSE ${merchant} END`
    : merchant;
  return sql`
    WITH effective_transactions AS (
      SELECT
        ${transactions.id},
        ${transactions.householdId},
        ${transactions.date},
        ${transactions.type},
        ${transactions.isPending},
        ${transactions.isExcludedFromReports},
        ${transactions.isPrivate},
        ${transactions.ownerUserId},
        ${transactions.accountId},
        ${transactions.currency},
        ${transactions.amount} AS parent_amount,
        COALESCE(s.category_id, ${transactions.categoryId}) AS category_id,
        ${visibleMerchant} AS merchant_id,
        COALESCE(s.amount, ${transactions.amount})::numeric AS amount
      FROM ${transactions}
      LEFT JOIN ${transactionSplits} s ON s.transaction_id = ${transactions.id}
      WHERE ${transactions.deletedAt} IS NULL
    )
  `;
}

export const bookedSpendingCurrency = sql<string | null>`
  CASE WHEN et.currency COLLATE "C" ~ '^[A-Za-z]{3}$' THEN upper(et.currency COLLATE "C") END
`;

export async function assertSpendingInputs(
  executor: TransactionType,
  effectiveEntries: SQL,
  scopedEntries: SQL,
): Promise<void> {
  // Select the parents contributing to this view, then reconcile all their
  // children, including allocations outside the selected categories or merchants.
  const { rows: [validation] } = await executor.execute<{ missing: boolean; invalid_amount: boolean }>(sql`
    ${effectiveEntries}, selected_parents AS (
      SELECT DISTINCT et.id, et.currency, et.parent_amount
      ${scopedEntries}
    )
    SELECT EXISTS (
      SELECT 1 FROM selected_parents et WHERE ${bookedSpendingCurrency} IS NULL
    ) AS missing, EXISTS (
      SELECT 1 FROM selected_parents p
      WHERE p.parent_amount::text IN ('NaN', 'Infinity', '-Infinity')
        OR EXISTS (
          SELECT 1 FROM ${transactionSplits} s
          WHERE s.transaction_id = p.id
          GROUP BY s.transaction_id
          HAVING SUM(s.amount) IS DISTINCT FROM p.parent_amount
            OR BOOL_OR(s.amount::text IN ('NaN', 'Infinity', '-Infinity'))
        )
    ) AS invalid_amount
  `);
  if (validation?.missing) throw new SpendingDenominationUnavailable();
  if (validation?.invalid_amount) {
    throw new SpendingDenominationUnavailable("Required allocation information is unavailable for this spending breakdown.");
  }
}
