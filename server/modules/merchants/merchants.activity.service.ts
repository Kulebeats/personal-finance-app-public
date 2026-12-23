/**
 * Merchant detail reads (ORG-006): spending analytics and the transaction list
 * behind GET /merchants/:id/analytics and GET /merchants/:id/transactions.
 *
 * - Household-scoped: an unknown or other-household merchant is 404. An
 *   archived (inactive) merchant still answers, because its history remains.
 * - Visibility: Merchant activity uses the caller's visible transactions
 *   and the projected merchant association for GRZ cash.
 * - Money: booked currency determines the dated-flow conversion into the
 *   household reporting currency. The list retains rows whose currency is
 *   unrecorded, with a null amount. Totals and amount filters require a known
 *   source currency. Missing FX for a recorded currency remains a 422
 *   MISSING_FX_RATE. Rate checks, amounts and counts share one REPEATABLE READ
 *   snapshot.
 * - Splits: a split transaction is counted once, under the parent's merchant
 *   with the parent's amount. The split-row helper (#211) is not on this ref.
 * - Analytics counts what spending reports count: posted expenses that are
 *   not excluded from reports, on accounts that do not hide their
 *   transactions. The list shows every visible transaction of the merchant.
 *
 * @module modules/merchants/activity.service
 */

import { and, asc, desc, eq, gte, isNotNull, lte, or, sql, type SQL } from "drizzle-orm";
import { accounts, households, merchants, transactions } from "@shared/schema";
import type { MoneyDto } from "@shared/money";
import { db } from "../../db";
import type { TransactionType } from "../../utils/withTransaction";
import { HttpError, NotFoundError } from "../../core/errors";
import { CalculationError } from "../../core/calculations/errors";
import { Money, toMoneyDto } from "../../core/money";
import { exactDivide, exactSum } from "../../core/money/exact-sum";
import { visibleTransactionPredicate } from "../../core/authz/transaction-visibility";
import { couponCashDescriptionFields } from "../../services/grz/couponCashDescription";
import { buildDatedFlowFxRateExpr } from "../../repositories/reports/fxRateExpr";
import { resolvedDatedFlowFxRate } from "../../repositories/fx/resolvedFxRate";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { logger } from "../../utils/logger";
import type { MerchantAnalyticsQuery, MerchantTransactionsQuery } from "./merchants.validation";

export interface MerchantAnalytics {
  totalSpent: MoneyDto;
  transactionCount: number;
  averageTransaction: MoneyDto;
  trend: Array<{ period: string; total: MoneyDto; count: number }>;
}

export interface MerchantTransactionRow {
  id: string;
  date: string;
  name: string;
  type: string;
  amount: MoneyDto | null;
  isPending: boolean;
  notes: string | null;
  accountId: string;
}

export interface MerchantTransactionsPage {
  transactions: MerchantTransactionRow[];
  /** `count` is the number of rows matching the filters, across all pages. */
  pagination: { limit: number; offset: number; count: number };
}

/** One read-only snapshot for a whole merchant read. */
function inOneSnapshot<T>(read: (tx: TransactionType) => Promise<T>): Promise<T> {
  return db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function assertMerchantInHousehold(tx: TransactionType, actor: HouseholdContext, merchantId: string): Promise<void> {
  const [row] = await tx.select({ id: merchants.id }).from(merchants)
    .where(and(eq(merchants.id, merchantId), eq(merchants.householdId, actor.householdId)))
    .limit(1);
  if (!row) throw new NotFoundError("Merchant not found");
}

class MerchantCurrencyUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "FINANCIAL_DATA_UNAVAILABLE";
}

async function householdCurrency(tx: TransactionType, householdId: string): Promise<string> {
  const [row] = await tx.select({ currency: households.currency }).from(households)
    .where(eq(households.id, householdId)).limit(1);
  if (!row) throw new NotFoundError("Household not found");
  if (!row.currency || !/^[A-Za-z]{3}$/.test(row.currency)) {
    throw new MerchantCurrencyUnavailable("The household reporting currency is unavailable.");
  }
  return row.currency.toUpperCase();
}

const cashDescription = couponCashDescriptionFields();

function visibleMerchantTransactionPredicate(actor: HouseholdContext, merchantId: string): SQL {
  // Withheld coupon cash keeps its ledger entry and loses its merchant association.
  return and(
    eq(transactions.merchantId, merchantId),
    visibleTransactionPredicate(actor),
    isNotNull(cashDescription.merchantId),
  )!;
}

/** The current account and household currencies cannot prove an old posting's unit. */
const recordedCurrency = sql<string | null>`
  CASE WHEN ${transactions.currency} COLLATE "C" ~ '^[A-Za-z]{3}$'
    THEN upper(${transactions.currency} COLLATE "C") END`;

function convertedAmount(householdId: string, base: string): SQL {
  const rate = buildDatedFlowFxRateExpr(recordedCurrency, base, sql`${transactions.date}`, { householdId });
  return sql`CASE WHEN ${recordedCurrency} IS NOT NULL THEN ${transactions.amount}::numeric * ${rate} END`;
}

function dateRange(query: { startDate?: string; endDate?: string }): SQL[] {
  const conditions: SQL[] = [];
  if (query.startDate) conditions.push(gte(transactions.date, query.startDate));
  if (query.endDate) conditions.push(lte(transactions.date, query.endDate));
  return conditions;
}

/** Check the same dates and candidate rows before computing money or comparing amounts. */
async function assertAmountsAvailable(
  tx: TransactionType, householdId: string, base: string, where: SQL, requireRecordedCurrency: boolean,
): Promise<void> {
  const missingRate = and(
    sql`${recordedCurrency} <> ${base}::text`,
    sql`${resolvedDatedFlowFxRate(householdId, recordedCurrency, base, sql`${transactions.date}`)} IS NULL`,
  );
  const [missing] = await tx
    .select({ currency: recordedCurrency, date: transactions.date })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(and(where, requireRecordedCurrency ? or(sql`${recordedCurrency} IS NULL`, missingRate) : missingRate))
    .orderBy(sql`(${recordedCurrency} IS NOT NULL)`, asc(transactions.date))
    .limit(1);
  if (!missing) return;
  if (missing.currency === null) {
    throw new MerchantCurrencyUnavailable("An included transaction has no recorded currency.");
  }
  logger.error("Missing FX rate for merchant activity", {
    householdId, fromCurrency: missing.currency, toCurrency: base, date: missing.date,
  });
  throw new CalculationError(
    "MISSING_FX_RATE",
    { from: missing.currency, to: base, date: missing.date },
    `Exchange rate unavailable for ${missing.currency} -> ${base} on ${missing.date}`,
  );
}

export async function getMerchantAnalytics(
  actor: HouseholdContext,
  merchantId: string,
  query: MerchantAnalyticsQuery,
): Promise<MerchantAnalytics> {
  return inOneSnapshot((tx) => readMerchantAnalytics(tx, actor, merchantId, query));
}

async function readMerchantAnalytics(
  tx: TransactionType,
  actor: HouseholdContext,
  merchantId: string,
  query: MerchantAnalyticsQuery,
): Promise<MerchantAnalytics> {
  await assertMerchantInHousehold(tx, actor, merchantId);
  const base = await householdCurrency(tx, actor.householdId);
  const where = and(
    visibleMerchantTransactionPredicate(actor, merchantId),
    eq(transactions.type, "expense"),
    eq(transactions.isPending, false),
    eq(transactions.isExcludedFromReports, false),
    eq(accounts.hideTransactions, false),
    ...dateRange(query),
  )!;
  await assertAmountsAvailable(tx, actor.householdId, base, where, true);

  const period = query.groupBy === "day"
    ? sql<string>`to_char(${transactions.date}, 'YYYY-MM-DD')`
    : sql<string>`to_char(${transactions.date}, 'YYYY-MM')`;
  const rows = await tx
    .select({
      period,
      total: sql<string>`sum(${convertedAmount(actor.householdId, base)})::text`,
      count: sql<number>`count(*)::int`,
    })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(where)
    .groupBy(period)
    .orderBy(period);

  const trend = rows.map((row) => ({ period: row.period, total: new Money(row.total, base), count: row.count }));
  // NEW-13F: the period sums are exact numeric; keep the header and average
  // exact too and round each emitted field once (toMoneyDto).
  const totalSpent = exactSum(trend.map((point) => point.total), base);
  const transactionCount = trend.reduce((sum, point) => sum + point.count, 0);
  const average = transactionCount > 0 ? exactDivide(totalSpent, transactionCount) : Money.zero(base);
  return {
    totalSpent: toMoneyDto(totalSpent, base),
    transactionCount,
    averageTransaction: toMoneyDto(average, base),
    trend: trend.map((point) => ({ period: point.period, total: toMoneyDto(point.total, base), count: point.count })),
  };
}

export async function listMerchantTransactions(
  actor: HouseholdContext,
  merchantId: string,
  query: MerchantTransactionsQuery,
): Promise<MerchantTransactionsPage> {
  return inOneSnapshot((tx) => readMerchantTransactions(tx, actor, merchantId, query));
}

async function readMerchantTransactions(
  tx: TransactionType,
  actor: HouseholdContext,
  merchantId: string,
  query: MerchantTransactionsQuery,
): Promise<MerchantTransactionsPage> {
  await assertMerchantInHousehold(tx, actor, merchantId);
  const base = await householdCurrency(tx, actor.householdId);
  const visible = and(
    visibleMerchantTransactionPredicate(actor, merchantId),
    ...dateRange(query),
    ...(query.categoryId ? [eq(transactions.categoryId, query.categoryId)] : []),
  )!;
  const comparingAmounts = query.minAmount !== undefined || query.maxAmount !== undefined;
  await assertAmountsAvailable(tx, actor.householdId, base, visible, comparingAmounts);

  const amount = convertedAmount(actor.householdId, base);
  // WHERE predicates can run in any order. Check eligibility before resolving FX.
  const amountForFilter = sql`CASE WHEN ${visible} THEN ${amount} END`;
  const where = and(
    visible,
    ...(query.minAmount !== undefined ? [sql`${amountForFilter} >= ${query.minAmount}::numeric`] : []),
    ...(query.maxAmount !== undefined ? [sql`${amountForFilter} <= ${query.maxAmount}::numeric`] : []),
  )!;
  // One connection, so the two statements run in turn inside the snapshot.
  const rows = await tx.select({
    id: transactions.id,
    date: transactions.date,
    name: cashDescription.name,
    type: transactions.type,
    amount: sql<string | null>`(${amount})::text`,
    isPending: transactions.isPending,
    notes: cashDescription.notes,
    accountId: transactions.accountId,
  })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(where)
    .orderBy(desc(transactions.date), desc(transactions.id))
    .limit(query.limit)
    .offset(query.offset);
  const [total] = await tx.select({ count: sql<number>`count(*)::int` })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(where);

  return {
    transactions: rows.map((row) => ({ ...row, amount: row.amount === null ? null : toMoneyDto(row.amount, base) })),
    pagination: { limit: query.limit, offset: query.offset, count: total?.count ?? 0 },
  };
}
