/**
 * Spending Report Repository
 *
 * Handles spending-related analytics:
 * - getSpendingBreakdown: breakdown by category/merchant/tag
 * - getSpendingTrend: trend with comparison
 * - getSubcategoryBreakdown: subcategory drill-down
 *
 * MIGRATION STATUS: Full implementation
 *
 * @module repositories/reports/SpendingReportRepository
 */

import { db } from "../../db";
import { sql, eq } from "drizzle-orm";
import { BaseReportRepository } from "./BaseReportRepository";
import type {
  ReportsSpendingBreakdownResponse,
  ReportsSpendingTrendResponse,
  ReportsSubcategoryBreakdownResponse,
} from "@shared/reports";
import type { MoneyDto } from "@shared/money";
import { Money } from "../../core/money";
import { actualsThrough, householdToday } from "../../services/householdCalendarToday";
import type {
  ReportsSpendingBreakdownQuery,
  ReportsSpendingTrendQuery,
  ReportsCashflowQuery,
} from "../../modules/reports/reports.validation";
import type { DateRangeFilter, QueryWithUser, SpendingBreakdownSnapshot } from "./types";
import {
  moneyFromDto,
  moneyFromValue,
  percentOf,
  toMoneyDtoSafe,
} from "./moneyUtils";

// Import cashflow for trend comparison
import { CashflowReportRepository } from "./CashflowReportRepository";
import { footToTotal } from "./footing";
import { comparedBucket, comparedRange } from "./trendComparison";
import { bucketMerchantTrend, type MerchantSpendingDay, type MerchantTrendComparison } from "./merchantTrendBuckets";
import {
  assertSpendingInputs, bookedSpendingCurrency, spendingBreakdownSelection, withSpendingBreakdownSnapshot,
} from "./spendingBreakdownInputs";
import { targetBreakdownRepository } from "./targetBreakdowns";

type SpendingBreakdownReadQuery = QueryWithUser<ReportsSpendingBreakdownQuery> & { requestedCategoryId?: string };
const isMerchantBreakdown = (query: SpendingBreakdownReadQuery) =>
  query.merchantId !== undefined || query.groupBy === "merchant" || query.groupBy === "merchantCategory";

/**
 * Repository for spending analytics.
 */
export class SpendingReportRepository extends BaseReportRepository {
  private cashflowRepo = new CashflowReportRepository();

  /**
   * Get spending breakdown by category, merchant, or tag.
   *
   * Inputs:
   * - householdId: household scope for all aggregates.
   * - query.from/query.to: inclusive date range (YYYY-MM-DD).
   * - query.groupBy: categoryGroup | category | merchantCategory | merchant | tag.
   * - query.type: income | expense (default expense).
   * - query.scope: household | mine.
   *
   * Behavior:
   * - Aggregates in household base currency using FX rate expression.
   * - Returns label/color fields based on grouping.
   * - Excludes soft-deleted transactions.
   *
   * Original: ReportRepository lines 121-359.
   */
  async getSpendingBreakdown(
    householdId: string,
    query: SpendingBreakdownReadQuery,
    snapshot?: SpendingBreakdownSnapshot,
  ): Promise<ReportsSpendingBreakdownResponse> {
    const merchantScoped = isMerchantBreakdown(query);
    const read = (current: SpendingBreakdownSnapshot) => this.readSpendingBreakdown(householdId, query, current, merchantScoped);
    if (snapshot && !merchantScoped) return read(snapshot);
    return withSpendingBreakdownSnapshot(householdId, query.userId, query.scope ?? "household", merchantScoped, read);
  }

  /** Compare two ranges with the same authority, grouping and household day. */
  getSpendingBreakdownPair(householdId: string, query: SpendingBreakdownReadQuery,
    previousRange: (today: string) => DateRangeFilter | null) {
    const merchantScoped = isMerchantBreakdown(query);
    return withSpendingBreakdownSnapshot(householdId, query.userId, query.scope ?? "household", merchantScoped, async snapshot => {
      const today = await householdToday(snapshot.tx, householdId);
      const current = await this.readSpendingBreakdown(householdId, query, snapshot, merchantScoped, today);
      const prior = previousRange(today);
      const previous = prior && await this.readSpendingBreakdown(householdId, { ...query, ...prior }, snapshot, merchantScoped, today);
      return { today, current, previous };
    });
  }

  private async readSpendingBreakdown(
    householdId: string,
    query: SpendingBreakdownReadQuery,
    snapshot: SpendingBreakdownSnapshot,
    merchantScoped: boolean,
    today?: string,
  ): Promise<ReportsSpendingBreakdownResponse> {
    const { from, to, limit = 10, includeOther = false, requestedCategoryId } = query;
    const { currency, tx: executor, activeAccountsOnly } = snapshot;
    const countedTo = today === undefined ? await actualsThrough(executor, householdId, to) : to < today ? to : today;
    const { groupBy, effectiveTransactions, scopedEntries } = spendingBreakdownSelection(
      householdId, { ...query, to: countedTo }, merchantScoped, activeAccountsOnly,
    );
    const fxRateExpr = this.buildFxRateExpr(
      bookedSpendingCurrency,
      currency,
      sql`et.date`, { householdId }
    );

    const selectEntityId =
      groupBy === "categoryGroup"
        ? sql`COALESCE(cg.id::text, 'uncategorized')`
        : groupBy === "category"
        ? sql`COALESCE(c.id::text, 'uncategorized')`
        : groupBy === "merchantCategory"
        ? sql`COALESCE(m.category, 'Uncategorized')`
        : groupBy === "tag"
        ? sql`COALESCE(tg.id::text, 'untagged')`
        : sql`COALESCE(m.id::text, 'no-merchant')`;

    const selectLabel =
      groupBy === "categoryGroup"
        ? sql`COALESCE(cg.name, 'Uncategorized')`
        : groupBy === "category"
        ? sql`COALESCE(c.name, 'Uncategorized')`
        : groupBy === "merchantCategory"
        ? sql`COALESCE(m.category, 'Uncategorized')`
        : groupBy === "tag"
        ? sql`COALESCE(tg.name, 'Untagged')`
        : sql`COALESCE(m.name, 'No merchant')`;

    const selectColor =
      groupBy === "category"
        ? sql`c.color`
        : groupBy === "tag"
        ? sql`tg.color`
        : sql`NULL`;

    await assertSpendingInputs(executor, effectiveTransactions, scopedEntries);

    await this.assertFxRatesAvailable(householdId, currency, {
      from,
      to: countedTo,
      rateSources: sql`
        ${effectiveTransactions}
        SELECT ${bookedSpendingCurrency} AS currency, et.date AS rate_date
        ${scopedEntries}
      `,
    }, executor);

    // The requested category can accompany the ranked rows without changing
    // the denominator, the ordinary ranks, or the existing output rounding.
    const rankedRows = requestedCategoryId === undefined
      ? sql`
          SELECT grouped.*, SUM(value) OVER () AS grand_total
          FROM grouped
          ORDER BY value DESC, 1
          LIMIT ${limit}::integer
        `
      : sql`
          SELECT ranked.*
          FROM (
            SELECT grouped.*, SUM(value) OVER () AS grand_total,
              ROW_NUMBER() OVER (ORDER BY value DESC, entity_id) AS row_rank
            FROM grouped
          ) ranked
          WHERE ranked.row_rank <= ${limit}::integer OR ranked.entity_id = ${requestedCategoryId}::text
          ORDER BY ranked.row_rank
        `;

    const result = await executor.execute<{
      entity_id: string;
      label: string;
      value: string;
      color: string | null;
      grand_total: string | null;
    }>(sql`
      ${effectiveTransactions}, grouped AS (
        SELECT
          ${selectEntityId} AS entity_id,
          ${selectLabel} AS label,
          SUM(et.amount * ${fxRateExpr}) AS value,
          ${selectColor} AS color
        ${scopedEntries}
        GROUP BY 1, 2, 4
      )
      ${rankedRows}
    `);

    const rows = result.rows || [];
    const totalTop = rows.reduce(
      (sum, r) => sum.add(moneyFromValue(r.value, currency)),
      Money.zero(currency)
    );

    const totalAll = moneyFromValue(rows[0]?.grand_total, currency);
    // NEW-34 (RC-11): the total rounds once; the items and Other foot to it.
    const footed = footToTotal([...rows.map((row) => moneyFromValue(row.value, currency)), totalAll.subtract(totalTop)], currency);
    const toMoneyValue = (value: Money) => toMoneyDtoSafe(value, currency);

    const items = rows.map((row, index) => {
      const rowValue = footed.parts[index];
      return {
        id: row.entity_id,
        label: row.label || "Uncategorized",
        value: toMoneyValue(rowValue),
        percent: percentOf(rowValue, footed.total, 2),
        color: row.color || undefined,
        entityType: groupBy as
          | "categoryGroup"
          | "category"
          | "merchant"
          | "merchantCategory"
          | "tag",
        entityId: row.entity_id,
      };
    });

    if (includeOther && !footed.parts[rows.length].isZero()) { // a net refund past the limit counts too
      const otherValue = footed.parts[rows.length];
      items.push({
        id: "other",
        label: "Other",
        value: toMoneyValue(otherValue),
        percent: percentOf(otherValue, footed.total, 2),
        entityType: groupBy as
          | "categoryGroup"
          | "category"
          | "merchant"
          | "merchantCategory"
          | "tag",
        entityId: "other",
        color: undefined,
      });
    }

    return {
      range: { from, to, baseCurrency: currency },
      groupBy,
      total: toMoneyValue(footed.total),
      items,
    };
  }

  /**
   * Get spending trend with optional comparison window.
   *
   * Inputs:
   * - from/to: inclusive date range (YYYY-MM-DD).
   * - interval: day | week | month (default month).
   * - compare: none | previous_period | previous_year.
   * - scope: household | mine.
   *
   * Behavior:
   * - Uses CashflowReportRepository to compute expenses series.
   * - Places each compared day under the current range's buckets and returns changePct.
   *
   * Original: ReportRepository lines 901-1015.
   */
  async getSpendingTrend(
    householdId: string,
    query: QueryWithUser<ReportsSpendingTrendQuery>
  ): Promise<ReportsSpendingTrendResponse> {
    const {
      from,
      to,
      interval = "month",
      compare = "none",
      includePending = false,
      includeTransfers = false,
      merchantId,
      timezone,
      userId,
      scope = "household",
    } = query;

    if (merchantId !== undefined) {
      return withSpendingBreakdownSnapshot(householdId, userId, scope, true,
        snapshot => this.readMerchantTrend(householdId, { ...query, merchantId }, snapshot));
    }

    const currency = await this.getHouseholdCurrency(householdId);

    // Get current period data
    const currentCashflow = await this.cashflowRepo.getCashflow(householdId, {
      from,
      to,
      interval,
      includePending,
      includeTransfers,
      merchantId,
      timezone,
      userId,
      scope,
    });
    const currentTotal = currentCashflow.totals.expenses;

    // The compared days are gathered under the current range's buckets before anything is rounded.
    let previousTotal: MoneyDto | undefined;
    let previousByDate = new Map<string, MoneyDto>();

    if (compare !== "none") {
      const previousRange = comparedRange({ from, to }, compare);
      const previousCashflow = await this.cashflowRepo.getCashflowByDay(householdId, {
        ...previousRange,
        includePending,
        includeTransfers,
        merchantId,
        timezone,
        userId,
        scope,
      }, day => comparedBucket(day, { from, to }, previousRange, compare, interval));
      previousTotal = previousCashflow.totals.expenses;
      previousByDate = new Map(previousCashflow.series.map(s => [s.periodStart, s.expenses]));
    }

    const currentTotalMoney = moneyFromDto(currentTotal, currency);
    const previousTotalMoney = previousTotal
      ? moneyFromDto(previousTotal, currency)
      : Money.zero(currency);
    const changePct =
      previousTotal && !previousTotalMoney.amount.isZero()
        ? percentOf(
            currentTotalMoney.subtract(previousTotalMoney),
            previousTotalMoney,
            2
          )
        : undefined;

    return {
      range: { from, to, interval, baseCurrency: currency },
      compare,
      totals: {
        current: currentTotal,
        previous: previousTotal,
        changePct:
          changePct !== undefined
            ? changePct
            : undefined,
      },
      series: currentCashflow.series.map((s) => ({
        date: s.periodStart,
        current: s.expenses,
        previous: previousByDate.get(s.periodStart),
      })),
    };
  }

  private async readMerchantTrend(
    householdId: string,
    query: QueryWithUser<ReportsSpendingTrendQuery> & { merchantId: string },
    { tx, currency }: SpendingBreakdownSnapshot,
  ): Promise<ReportsSpendingTrendResponse> {
    const { from, to, interval = "month", compare = "none" } = query;
    const comparison: MerchantTrendComparison | undefined = compare === "none" ? undefined
      : { mode: compare, range: comparedRange({ from, to }, compare) };
    const firstDate = comparison?.range.from ?? from;
    const countedTo = await actualsThrough(tx, householdId, to);
    const { effectiveTransactions, scopedEntries } = spendingBreakdownSelection(householdId, {
      ...query, from: firstDate, to: countedTo, groupBy: "merchant", type: "expense",
    }, true);
    // Exclude dates between the two windows from row validation and rate lookup as well as the total.
    const entries = comparison
      ? sql`${scopedEntries} AND (et.date <= ${comparison.range.to}::date OR et.date >= ${from}::date)`
      : scopedEntries;
    await assertSpendingInputs(tx, effectiveTransactions, entries);
    await this.assertFxRatesAvailable(householdId, currency, {
      from: firstDate, to: countedTo,
      rateSources: sql`${effectiveTransactions} SELECT ${bookedSpendingCurrency} AS currency, et.date AS rate_date ${entries}`,
    }, tx);

    const fxRate = this.buildFxRateExpr(bookedSpendingCurrency, currency, sql`et.date`, { householdId });
    const { rows } = await tx.execute<MerchantSpendingDay>(sql`
      ${effectiveTransactions}
      SELECT to_char(et.date, 'YYYY-MM-DD') AS day, SUM(et.amount * ${fxRate})::text AS amount
      ${entries}
      GROUP BY et.date
    `);
    return bucketMerchantTrend(rows, { from, to, interval, baseCurrency: currency }, comparison);
  }

  /**
   * Get subcategory breakdown for a parent category or group.
   *
   * Inputs:
   * - from/to: inclusive date range (YYYY-MM-DD).
   * - categoryId/groupId: optional filter to narrow results.
   * - scope/userId: household or user-specific view.
   *
   * Behavior:
   * - Groups income and expenses by category, savings by goal and debt by receiving account.
   * - Applies category and group filters to income and expenses.
   *
   * Original: ReportRepository lines 2641-2705.
   */
  async getSubcategoryBreakdown(
    householdId: string,
    query: {
      from: string;
      to: string;
      type?: string;
      categoryId?: string;
      scope?: string;
      includePending?: boolean;
      userId?: string;
      confidenceLevel?: number;
      groupId?: string;
    }
  ): Promise<ReportsSubcategoryBreakdownResponse> {
    if (query.type === "savingsContributions" || query.type === "debt") {
      return targetBreakdownRepository.getBreakdown(householdId, { ...query, type: query.type });
    }
    const {
      from,
      to,
      type: requestedType,
      scope = "household",
      includePending = false,
      userId,
      categoryId,
      groupId,
    } = query;
    const normalizedCategoryId = categoryId?.toLowerCase();
    const type = requestedType === "income" ? "income" : "expense";

    // Get spending breakdown filtered by parent category or group if provided
    const breakdown = await this.getSpendingBreakdown(householdId, {
      from,
      to,
      groupBy: "category",
      type,
      scope: scope as "household" | "mine",
      userId,
      categoryGroupId: groupId,
      includePending,
      requestedCategoryId: normalizedCategoryId,
    });

    const items = breakdown.items
      .filter((item) => !normalizedCategoryId || item.entityId === normalizedCategoryId)
      .map((item) => ({
        id: item.entityId,
        label: item.label,
        parentCategory: { id: item.entityId, name: item.label },
        value: item.value,
        percent: item.percent,
        color: item.color,
      }));

    return {
      range: { from, to, currency: breakdown.range.baseCurrency },
      type,
      categoryId,
      total: breakdown.total,
      items,
    };
  }
}

// Singleton instance
export const spendingReportRepository = new SpendingReportRepository();
