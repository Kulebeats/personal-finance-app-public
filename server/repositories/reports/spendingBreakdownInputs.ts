import { eq, sql, type SQL } from "drizzle-orm";
import {
  accounts, categories, categoryGroups, households, merchants, tags, transactions, transactionSplits, transactionTags,
} from "@shared/schema";
import { db } from "../../db";
import { ForbiddenError, HttpError } from "../../core/errors";
import { protectedCouponCashDescription } from "../../services/grz/couponCashDescription";
import { withheldScheduledCopy } from "../../services/recurring/RecurringCustodyText";
import type { TransactionType } from "../../utils/withTransaction";
import { readAccountActor } from "../AccountReadAudience";
import { flowExpense, flowIncome } from "./flowClassification";
import type { QueryWithUser, SpendingBreakdownSnapshot } from "./types";
import type { ReportsSpendingBreakdownQuery } from "../../modules/reports/reports.validation";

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

function effectiveSpendingEntries(merchantScoped: boolean): SQL {
  // Keep withheld coupon cash in the anonymous bucket even when a split assigns a merchant.
  const merchant = sql`COALESCE(s.merchant_id, ${transactions.merchantId})`;
  const visibleMerchant = merchantScoped
    ? sql`CASE WHEN ${protectedCouponCashDescription()} OR ${withheldScheduledCopy("merchantId")} THEN NULL ELSE ${merchant} END`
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
        ${transactions.isTransferIn},
        ${transactions.transferAccountId},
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

export function spendingBreakdownSelection(
  householdId: string,
  query: QueryWithUser<ReportsSpendingBreakdownQuery>,
  merchantScoped: boolean,
  activeAccountsOnly = false,
) {
  const {
    from, to, groupBy = "categoryGroup", includePending = false, includeTransfers = false,
    scope = "household", type = "expense", merchantId, categoryGroupId, userId,
  } = query;
  const merchantFilterId = merchantId ?? null;
  const categoryGroupFilterId = categoryGroupId ?? null;
  const groupUsesCategory = groupBy === "categoryGroup" || groupBy === "category";

  const merchantJoin = merchantScoped
    ? sql`LEFT JOIN ${merchants} m ON m.id = et.merchant_id AND m.household_id = et.household_id`
    : sql``;
  const merchantFilter = merchantFilterId === null
    ? sql``
    : sql`AND m.id = ${merchantFilterId}::uuid`;

  // Expand only scoped tag links. With no scoped match the outer join
  // supplies one untagged row for each effective transaction entry.
  const groupingJoins =
    groupBy === "tag"
      ? sql`
          LEFT JOIN LATERAL (
            SELECT tag.id, tag.name, tag.color
            FROM ${transactionTags} tt
            JOIN ${tags} tag ON tag.id = tt.tag_id AND tag.household_id = et.household_id
            WHERE tt.transaction_id = et.id
          ) tg ON TRUE
        `
      : groupUsesCategory
      ? sql`
          LEFT JOIN ${categories} c ON c.id = et.category_id AND c.household_id = et.household_id
          LEFT JOIN ${categoryGroups} cg ON cg.id = c.group_id AND cg.household_id = et.household_id
        `
      : sql``;

  const categoryGroupFilterClause =
    groupUsesCategory
      ? sql`AND (et.category_id IS NULL OR c.id IS NOT NULL) AND (c.group_id IS NULL OR cg.id IS NOT NULL)
            AND (${categoryGroupFilterId}::uuid IS NULL OR cg.id = ${categoryGroupFilterId}::uuid)`
      : sql``;

  // The cash-flow totals' own rule, so the rows add up to them with transfers included too.
  const flowOfType = type === "income" ? flowIncome : flowExpense;
  const countsAsType = flowOfType({
    type: sql`et.type`, isTransferIn: sql`et.is_transfer_in`, householdId: sql`et.household_id`,
    accountId: sql`et.account_id`, transferAccountId: sql`et.transfer_account_id`,
  }, includeTransfers);
  const effectiveTransactions = effectiveSpendingEntries(merchantScoped);
  const scopedEntries = sql`
    FROM effective_transactions et
    JOIN ${accounts} a ON a.id = et.account_id AND a.household_id = et.household_id
    ${merchantJoin}
    ${groupingJoins}
    WHERE et.household_id = ${householdId}::uuid
      AND ${countsAsType}
      AND et.is_excluded_from_reports = FALSE ${activeAccountsOnly ? sql`AND a.deleted_at IS NULL` : sql``}
      AND et.date >= ${from}::date
      AND et.date <= ${to}::date
      ${merchantFilter}
      ${categoryGroupFilterClause}
      AND (${includePending}::boolean = TRUE OR et.is_pending = FALSE)
      AND (${scope}::text = 'household' OR et.owner_user_id = ${userId}::uuid)
      AND (a.is_private = FALSE OR a.owner_user_id = ${userId}::uuid)
      AND (et.is_private = FALSE OR et.owner_user_id = ${userId}::uuid)
      AND (a.hide_transactions = FALSE OR a.hide_transactions IS NULL)
      ${merchantScoped ? sql`AND a.deleted_at IS NULL` : sql``}
  `;

  return { groupBy, effectiveTransactions, scopedEntries };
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
