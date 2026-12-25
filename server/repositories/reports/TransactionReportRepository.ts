/**
 * Transaction Report Repository
 *
 * Handles transaction drilldown queries:
 * - getTransactions: paginated transactions with cursor
 *
 * MIGRATION STATUS: Full implementation
 *
 * @module repositories/reports/TransactionReportRepository
 */

import { db } from "../../db";
import {
  sql,
  and,
  eq,
  gte,
  lte,
  isNull,
  desc,
  asc,
  or,
  ilike,
  inArray,
  type SQL,
} from "drizzle-orm";
import type { PgSelect } from "drizzle-orm/pg-core";
import {
  transactions,
  transactionTags,
  tags,
  categories,
  categoryGroups,
  households,
  merchants,
  accounts,
  transactionSplits,
} from "@shared/schema";
import { BaseReportRepository } from "./BaseReportRepository";
import {
  parseCursor,
  encodeCursor,
} from "../../modules/reports/reports.validation";
import type { ReportsTransactionsResponse } from "@shared/reports";
import { toMoneyDto } from "../../core/money";
import { ForbiddenError, HttpError } from "../../core/errors";
import { readAccountActor } from "../AccountReadAudience";
import { actualsThrough } from "../../services/householdCalendarToday";
import type { ReportsTransactionsQuery } from "../../modules/reports/reports.validation";
import type { QueryWithUser } from "./types";
import { moneyFromValue } from "./moneyUtils";
import { allocationAmount, allocationCategoryId, allocationKey, splitAllocationJoin } from "./splitAllocation";
import Decimal from "decimal.js";
import { couponCashDescriptionFields } from "../../services/grz/couponCashDescription";
import type { TransactionType as DatabaseTransaction } from "../../utils/withTransaction";

// ISSUE-RPT-005 FIX: Define proper type for transaction type filter
type TransactionType = "income" | "expense" | "transfer";

export class TransactionReportDenominationUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "FINANCIAL_DATA_UNAVAILABLE";

  constructor() {
    super("Required currency information is unavailable for this transaction report.");
  }
}

const bookedCurrency = sql<string | null>`
  CASE WHEN ${transactions.currency} COLLATE "C" ~ '^[A-Za-z]{3}$'
    THEN upper(${transactions.currency} COLLATE "C") END
`;

/**
 * Repository for transaction drilldown.
 */
export class TransactionReportRepository extends BaseReportRepository {
  /**
   * Get paginated transactions with cursor
   * Original: ReportRepository lines 1823-2098
   */
  async getTransactions(
    householdId: string,
    query: QueryWithUser<ReportsTransactionsQuery>, tx?: DatabaseTransaction
  ): Promise<ReportsTransactionsResponse> {
    const { userId } = query;
    if (!userId) throw new ForbiddenError("Report access unavailable");
    // CSV passes its existing repeatable-read publication transaction.
    if (tx) return this.readTransactions(tx, householdId, query, userId);
    return db.transaction((readTx) => this.readTransactions(readTx, householdId, query, userId),
      { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  private async readTransactions(
    tx: DatabaseTransaction,
    householdId: string,
    query: ReportsTransactionsQuery,
    userId: string,
  ): Promise<ReportsTransactionsResponse> {
    const cashDescription = couponCashDescriptionFields();
    const {
      from,
      to,
      categoryId,
      categoryGroupId,
      merchantId,
      accountId,
      tagId,
      type,
      search,
      sort = "date_desc",
      limit = 50,
      cursor,
      scope: requestedScope,
      includePending = false,
      includeTransfers = false,
    } = query;

    const { role } = await readAccountActor(tx, householdId, userId, "financial.read");
    const canReadHousehold = role === "owner" || role === "admin";
    const scope = requestedScope ?? (canReadHousehold ? "household" : "mine");
    if (scope === "household" && !canReadHousehold) {
      throw new ForbiddenError("Household scope requires admin or owner role");
    }
    const [household] = await tx.select({ currency: households.currency }).from(households)
      .where(eq(households.id, householdId)).limit(1);
    if (!household?.currency || !/^[A-Za-z]{3}$/.test(household.currency)) {
      throw new TransactionReportDenominationUnavailable();
    }
    const baseCurrency = household.currency.toUpperCase();

    // The rows behind the totals: a posting whose date has not arrived is in neither.
    const countedTo = await actualsThrough(tx, householdId, to);

    // Build conditions
    const conditions = [
      eq(transactions.householdId, householdId),
      isNull(transactions.deletedAt),
      isNull(accounts.deletedAt),
      eq(transactions.isExcludedFromReports, false),
      gte(transactions.date, from),
      lte(transactions.date, countedTo),
      or(eq(transactions.isPrivate, false), eq(transactions.ownerUserId, userId))!,
      or(eq(accounts.isPrivate, false), eq(accounts.ownerUserId, userId))!,
      or(eq(accounts.hideTransactions, false), isNull(accounts.hideTransactions))!,
    ];

    if (categoryId) conditions.push(eq(categories.id, categoryId));
    if (categoryGroupId) conditions.push(eq(categoryGroups.id, categoryGroupId));
    if (merchantId) conditions.push(eq(merchants.id, merchantId));
    if (accountId) conditions.push(eq(transactions.accountId, accountId));
    if (type) conditions.push(eq(transactions.type, type as TransactionType));
    if (!type && !includeTransfers) {
      conditions.push(
        sql`${transactions.type} NOT IN ('transfer', 'balance_adjustment')`
      );
    }

    if (search && search.trim().length > 0) {
      const pattern = `%${search.trim()}%`;
      conditions.push(
        or(
          ilike(cashDescription.name, pattern),
          ilike(cashDescription.notes, pattern),
          ilike(merchants.name, pattern)
        )!
      );
    }

    if (!includePending) {
      conditions.push(eq(transactions.isPending, false));
    }

    if (scope === "mine") {
      conditions.push(eq(transactions.ownerUserId, userId));
    }

    if (tagId) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM ${transactionTags}
          JOIN ${tags} ON ${tags.id} = ${transactionTags.tagId} AND ${tags.householdId} = ${transactions.householdId}
          WHERE ${transactionTags.transactionId} = ${transactions.id}
            AND ${tags.id} = ${tagId}::uuid
        )`
      );
    }

    // Use the same allocation joins and visibility predicates for both preflights
    // and the page. A split uses its parent's booked currency and posting date.
    const accountJoin = and(eq(accounts.id, transactions.accountId), eq(accounts.householdId, householdId));
    const entryEligibility = and(...conditions)!;
    const withEntrySources = <Query extends PgSelect>(query: Query, predicate: SQL | undefined) =>
      query
        .innerJoin(accounts, accountJoin)
        .leftJoin(merchants, and(eq(merchants.id, cashDescription.merchantId), eq(merchants.householdId, householdId)))
        .leftJoin(transactionSplits, splitAllocationJoin)
        .leftJoin(categories, and(sql`${categories.id} = ${allocationCategoryId}`, eq(categories.householdId, householdId)))
        .leftJoin(categoryGroups, and(eq(categoryGroups.id, categories.groupId), eq(categoryGroups.householdId, householdId)))
        .where(predicate);

    const rateSources = withEntrySources(tx.select({
      currency: bookedCurrency.as("currency"),
      rateDate: sql`${transactions.date}`.as("rate_date"),
    }).from(transactions).$dynamic(), entryEligibility);
    const { rows: unknownCurrencies } = await tx.execute<{ missing: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM (${rateSources}) eligible WHERE eligible.currency IS NULL) AS missing
    `);
    if (unknownCurrencies[0]?.missing) throw new TransactionReportDenominationUnavailable();
    await this.assertFxRatesAvailable(householdId, baseCurrency, { from, to: countedTo, rateSources: sql`${rateSources}` }, tx);

    const fxRateExpr = this.buildFxRateExpr(bookedCurrency, baseCurrency, sql`${transactions.date}`, { householdId });
    const amountBaseExpr = sql<string | number | null>`${allocationAmount}::numeric * ${fxRateExpr}`;
    const cursorData = parseCursor(cursor);
    const isAmountSort = sort.startsWith("amount");
    const isAsc = sort.endsWith("asc");
    const cursorAmount = cursorData?.amount === undefined ? undefined : new Decimal(cursorData.amount).toString();
    const pageConditions = [entryEligibility];

    // Cursor-based pagination
    if (cursorData) {
      if (isAmountSort && cursorAmount !== undefined) {
        // PostgreSQL can evaluate the cursor comparison before the other WHERE predicates.
        // Keep the throwing FX conversion behind the eligibility check, including the account join.
        const amountExpr = sql`
          CASE WHEN ${and(accountJoin, entryEligibility)} THEN ${amountBaseExpr} END
        `;
        const amountCompare = isAsc
          ? sql`${amountExpr} > ${cursorAmount}::numeric`
          : sql`${amountExpr} < ${cursorAmount}::numeric`;
        const dateCompare = isAsc
          ? sql`${transactions.date} > ${cursorData.date}`
          : sql`${transactions.date} < ${cursorData.date}`;
        const idCompare = isAsc
          ? sql`${allocationKey} > ${cursorData.id}::uuid`
          : sql`${allocationKey} < ${cursorData.id}::uuid`;

        pageConditions.push(
          or(
            amountCompare,
            and(
              sql`${amountExpr} = ${cursorAmount}::numeric`,
              or(
                dateCompare,
                and(eq(transactions.date, cursorData.date), idCompare)
              )
            )
          )!
        );
      } else {
        const dateCompare = isAsc
          ? sql`${transactions.date} > ${cursorData.date}`
          : sql`${transactions.date} < ${cursorData.date}`;
        const idCompare = isAsc
          ? sql`${allocationKey} > ${cursorData.id}::uuid`
          : sql`${allocationKey} < ${cursorData.id}::uuid`;

        pageConditions.push(
          or(
            dateCompare,
            and(eq(transactions.date, cursorData.date), idCompare)
          )!
        );
      }
    }

    const fetchLimit = limit + 1;

    const rows = await withEntrySources(tx.select({
      id: transactions.id,
      date: transactions.date,
      name: cashDescription.name,
      type: transactions.type,
      splitId: transactionSplits.id,
      amount: allocationAmount,
      amountBase: amountBaseExpr,
      transactionCurrency: bookedCurrency,
      isPending: transactions.isPending,
      notes: cashDescription.notes,
      merchantId: merchants.id,
      merchantName: merchants.name,
      categoryId: categories.id,
      categoryName: categories.name,
      categoryGroupId: categoryGroups.id,
      accountId: transactions.accountId,
      accountName: accounts.name,
      reviewedAt: transactions.reviewedAt,
      isTransferIn: transactions.isTransferIn,
    }).from(transactions).$dynamic(), and(...pageConditions))
      .orderBy(
        ...(isAmountSort
          ? [
              isAsc ? asc(amountBaseExpr) : desc(amountBaseExpr),
              isAsc ? asc(transactions.date) : desc(transactions.date),
              isAsc ? asc(allocationKey) : desc(allocationKey),
            ]
          : [
              isAsc ? asc(transactions.date) : desc(transactions.date),
              isAsc ? asc(allocationKey) : desc(allocationKey),
            ])
      )
      .limit(fetchLimit);

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);

    const lastItem = items[items.length - 1];
    const nextCursor =
      hasMore && lastItem
        ? encodeCursor(
            lastItem.date,
            lastItem.splitId ?? lastItem.id,
            isAmountSort ? (lastItem.amountBase ?? undefined) : undefined
          )
        : null;

    const transactionIds = items.map((row) => row.id);
    const tagsByTransaction = new Map<
      string,
      Array<{ id: string; name: string }>
    >();

    if (transactionIds.length > 0) {
      const tagRows = await tx
        .select({
          transactionId: transactionTags.transactionId,
          tagId: tags.id,
          tagName: tags.name,
        })
        .from(transactionTags)
        .innerJoin(tags, and(eq(tags.id, transactionTags.tagId), eq(tags.householdId, householdId)))
        .where(inArray(transactionTags.transactionId, transactionIds));

      for (const row of tagRows) {
        if (!row.tagId || !row.tagName) continue;
        const existing = tagsByTransaction.get(row.transactionId) || [];
        existing.push({ id: row.tagId, name: row.tagName });
        tagsByTransaction.set(row.transactionId, existing);
      }
    }

    return {
      page: { limit, nextCursor },
      items: items.map((row) => {
        const rowCurrency = row.transactionCurrency;
        if (!rowCurrency || row.amountBase === null) throw new TransactionReportDenominationUnavailable();
        const amount = moneyFromValue(row.amount, rowCurrency);
        const baseAmount = moneyFromValue(row.amountBase, baseCurrency);
        const isNegative =
          row.type === "expense" ||
          (row.type === "transfer" && row.isTransferIn === false);

        return {
          id: row.id,
          splitId: row.splitId ?? null,
          date: row.date,
          name: row.name,
          type: row.type as "income" | "expense" | "transfer",
          amount: toMoneyDto(amount, rowCurrency),
          signedAmount: toMoneyDto(
            isNegative ? amount.negated() : amount,
            rowCurrency
          ),
          currency: rowCurrency,
          baseCurrency,
          amountBase: toMoneyDto(baseAmount, baseCurrency),
          signedAmountBase: toMoneyDto(
            isNegative ? baseAmount.negated() : baseAmount,
            baseCurrency
          ),
          isPending: row.isPending,
          notes: row.notes,
          reviewedAt:
            row.reviewedAt instanceof Date
              ? row.reviewedAt.toISOString()
              : typeof row.reviewedAt === "string"
                ? row.reviewedAt
                : null,
          merchant: row.merchantId
            ? { id: row.merchantId, name: row.merchantName || "Unknown" }
            : null,
          category: row.categoryId
            ? {
                id: row.categoryId,
                name: row.categoryName || "Uncategorized",
                groupId: row.categoryGroupId || "",
              }
            : null,
          account: row.accountId
            ? { id: row.accountId, name: row.accountName || "Unknown" }
            : null,
          tags: tagsByTransaction.get(row.id) || null,
        };
      }),
    };
  }
}

// Singleton instance
export const transactionReportRepository = new TransactionReportRepository();
