/**
 * Cashflow Series Repository
 *
 * getCashflow (income vs expenses over time), moved unchanged out of
 * CashflowReportRepository.ts to keep it under the Rule 2 LOC limit.
 * CashflowReportRepository extends this class, so its public API, including
 * getCashflow, is unchanged.
 *
 * @module repositories/reports/CashflowSeriesRepository
 */

import { db } from "../../db";
import { sql } from "drizzle-orm";
import {
  transactions,
  accounts,
  merchants,
  holdings,
  investmentTransactions,
} from "@shared/schema";
import { ForbiddenError, HttpError } from "../../core/errors";
import { Money } from "../../core/money";
import type { TransactionType } from "../../utils/withTransaction";
import { readAccountActor } from "../AccountReadAudience";
import { householdToday } from "../../services/householdCalendarToday";
import { BaseReportRepository } from "./BaseReportRepository";
import { bucketKeys, bucketLabel } from "./cashflowBuckets";
import type { ReportsCashflowResponse } from "@shared/reports";
import type { ReportsCashflowQuery } from "../../modules/reports/reports.validation";
import type { QueryWithUser, ReportSnapshot } from "./types";
import {
  moneyFromValue,
  percentOf,
  toMoneyDtoSafe,
} from "./moneyUtils";
import { flowDebtRepayment, flowExpense, flowIncome, flowRowFilter } from "./flowClassification";

const flowCols = {
  type: sql`t.type`, isTransferIn: sql`t.is_transfer_in`, householdId: sql`t.household_id`,
  accountId: sql`t.account_id`, transferAccountId: sql`t.transfer_account_id`,
};

export const bookedCashflowCurrency = sql`CASE WHEN t.currency COLLATE "C" ~ '^[A-Za-z]{3}$'
  THEN upper(t.currency COLLATE "C") END`;

export class CashflowDenominationUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "FINANCIAL_DATA_UNAVAILABLE";

  constructor() {
    super("Required booked currency information is unavailable for this cash flow report.");
  }
}

/** Actual cash-flow series shared by JSON, CSV and the reports that use them. */
export class CashflowSeriesRepository extends BaseReportRepository {
  /**
   * Get cashflow (income vs expenses over time)
   */
  async getCashflow(
    householdId: string,
    query: QueryWithUser<ReportsCashflowQuery>,
    snapshot?: ReportSnapshot,
  ): Promise<ReportsCashflowResponse> {
    if (snapshot) return (await this.readCashflow(snapshot.tx, householdId, query, snapshot.today)).report;
    return db.transaction(async tx => (await this.readCashflow(tx, householdId, query)).report,
      { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  /**
   * The range's cash flow under buckets the caller names for each day. The days are added up exactly and
   * each bucket is rounded once, as in getCashflow. Only `series` and `totals` describe the named buckets.
   */
  async getCashflowByDay(
    householdId: string, query: Omit<QueryWithUser<ReportsCashflowQuery>, "interval">, bucketOf: (day: string) => string,
  ): Promise<ReportsCashflowResponse> {
    return db.transaction(
      async tx => (await this.readCashflow(tx, householdId, { ...query, interval: "day" }, undefined, bucketOf)).report,
      { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  protected async readCashflowUnits(tx: TransactionType, currency: string, rateSources: ReturnType<typeof sql>) {
    const { rows: [units] } = await tx.execute<{ has_unknown_unit: boolean; has_foreign_currency: boolean }>(sql`
      SELECT COALESCE(bool_or(currency IS NULL), false) AS has_unknown_unit,
        COALESCE(bool_or(currency <> ${currency}::text), false) AS has_foreign_currency
      FROM (${rateSources}) contributing
    `);
    if (!units) throw new Error("Cash flow report could not verify contributing currencies");
    if (units.has_unknown_unit) throw new CashflowDenominationUnavailable();
    return units;
  }

  /** The report with the household date it counted to, so a caller reading more never asks the clock again. */
  protected async readCashflow(
    tx: TransactionType, householdId: string, query: QueryWithUser<ReportsCashflowQuery>, knownToday?: string,
    bucketOf: (periodStart: string) => string = periodStart => periodStart,
  ): Promise<{ report: ReportsCashflowResponse; today: string }> {
    const {
      from,
      to,
      interval = "month",
      includePending = false,
      includeTransfers = false,
      merchantId,
      scope = "household",
      userId,
    } = query;

    if (userId) {
      const { role } = await readAccountActor(tx, householdId, userId, "financial.read");
      // Signed routes supply their resolved scope; direct readers retain the existing default.
      if (query.scope === "household" && role !== "owner" && role !== "admin") {
        throw new ForbiddenError("Household scope requires admin or owner role");
      }
    }
    const currency = await this.getHouseholdCurrency(householdId, tx);
    const merchantFilterId = merchantId ?? null;
    // VAL-04: a posting dated after the household's today is not an actual yet, nor is its rate needed.
    const today = knownToday ?? await householdToday(tx, householdId);
    const countedTo = to < today ? to : today;

    const truncInterval = interval === "week" ? "week" : interval;
    // NEW-15: `date` columns are already calendar days. Truncate them as naive
    // timestamps so the bucket never depends on the session or request zone
    // (`AT TIME ZONE` made an instant at local midnight, then ::date ran in the
    // session zone and moved every day east of UTC back by one).
    const periodExpr = sql`date_trunc(${truncInterval}::text, t.date::timestamp)::date`;

    const currencyExpr = bookedCashflowCurrency;
    const incomeFlow = flowIncome(flowCols, includeTransfers);
    const expenseFlow = flowExpense(flowCols, includeTransfers);
    const debtFlow = flowDebtRepayment(flowCols);
    const fxRateExpr = this.buildFxRateExpr(currencyExpr, currency, sql`t.date`, { householdId });

    const investmentPeriodExpr = sql`date_trunc(${truncInterval}::text, t.transaction_date::timestamp)::date`;
    const investmentFxRateExpr = this.buildFxRateExpr(
      currencyExpr,
      currency,
      sql`t.transaction_date`, { householdId },
    );

    const merchantFilter = merchantFilterId === null ? sql`` : sql`
      AND EXISTS (
        SELECT 1 FROM ${merchants} m
        WHERE m.id = ${merchantFilterId}::uuid AND m.id = t.merchant_id AND m.household_id = t.household_id
      )
    `;
    const cashEntries = sql`
      FROM ${transactions} t
      JOIN ${accounts} a ON a.id = t.account_id AND a.household_id = t.household_id
      WHERE t.household_id = ${householdId}::uuid
        AND t.deleted_at IS NULL
        AND t.is_excluded_from_reports = FALSE
        AND t.date >= ${from}::date
        AND t.date <= ${countedTo}::date
        ${merchantFilter}
        AND (${includePending}::boolean = TRUE OR t.is_pending = FALSE)
        AND ${flowRowFilter(flowCols, includeTransfers)}
        AND (${scope}::text = 'household' OR t.owner_user_id = ${userId}::uuid)
        AND (t.is_private = FALSE OR t.owner_user_id = ${userId}::uuid)
        AND (a.is_private = FALSE OR a.owner_user_id = ${userId}::uuid)
        AND (a.hide_transactions = FALSE OR a.hide_transactions IS NULL)
    `;
    const orphanEntries = sql`
      FROM ${investmentTransactions} t
      JOIN ${accounts} a ON a.id = t.account_id AND a.household_id = t.household_id
      WHERE t.household_id = ${householdId}::uuid
        AND t.linked_transaction_id IS NULL
        AND t.type IN ('dividend', 'interest', 'coupon')
        AND t.transaction_date >= ${from}::date
        AND t.transaction_date <= ${countedTo}::date
        AND a.deleted_at IS NULL
        AND (a.is_private = FALSE OR a.owner_user_id = ${userId}::uuid)
        AND (t.holding_id IS NULL OR EXISTS (
          SELECT 1 FROM ${holdings} h
          JOIN ${accounts} custody ON custody.id = h.account_id AND custody.household_id = h.household_id
          WHERE h.id = t.holding_id AND h.household_id = t.household_id AND custody.deleted_at IS NULL
            AND (custody.is_private = FALSE OR custody.owner_user_id = ${userId}::uuid)
        ))
    `;

    const orphanRateSources = merchantFilterId === null ? sql`
      UNION ALL
      SELECT ${currencyExpr} AS currency, t.transaction_date AS rate_date
      ${orphanEntries}
    ` : sql``;
    // A transfer that contributes zero to every CASE below does not use a rate.
    const rateSources = sql`
      SELECT ${currencyExpr} AS currency, t.date AS rate_date
      ${cashEntries}
      AND (${incomeFlow} OR ${expenseFlow} OR ${debtFlow})
      ${orphanRateSources}
    `;
    const units = await this.readCashflowUnits(tx, currency, rateSources);
    await this.assertFxRatesAvailable(householdId, currency, { from, to: countedTo, rateSources }, tx);

    const result = await tx.execute<{
      period_start: string;
      income: string;
      expenses: string;
      debt: string;
    }>(sql`
      SELECT
        to_char(${periodExpr}, 'YYYY-MM-DD') AS period_start,
        SUM(CASE WHEN ${incomeFlow} THEN t.amount::numeric * ${fxRateExpr} ELSE 0 END) AS income,
        SUM(CASE WHEN ${expenseFlow} THEN t.amount::numeric * ${fxRateExpr} ELSE 0 END) AS expenses,
        -- NEW-06: debt = repayments only; card purchases are expenses above.
        SUM(CASE WHEN ${debtFlow} THEN t.amount::numeric * ${fxRateExpr} ELSE 0 END) AS debt
      ${cashEntries}
      GROUP BY 1
      ORDER BY 1
    `);

    const regularRows = result.rows || [];

    // Query for orphaned investment income
    const orphanRows =
      merchantFilterId !== null
        ? []
        : (
            await tx.execute<{
              period_start: string;
              income: string;
            }>(sql`
              SELECT
                to_char(${investmentPeriodExpr}, 'YYYY-MM-DD') AS period_start,
                SUM(t.amount::numeric * ${investmentFxRateExpr}) AS income
              ${orphanEntries}
            GROUP BY 1
          `)
          ).rows || [];

    // Merge data sources
    const dataByPeriod = new Map<
      string,
      { income: Money; expenses: Money; debt: Money }
    >();

    const zero = Money.zero(currency);

    // Bucket keys are the SQL's calendar days as text: never parsed into a host-zone Date.
    for (const row of regularRows) {
      const key = bucketOf(row.period_start);
      const current = dataByPeriod.get(key) || { income: zero, expenses: zero, debt: zero };
      current.income = current.income.add(moneyFromValue(row.income, currency));
      current.expenses = current.expenses.add(moneyFromValue(row.expenses, currency));
      current.debt = current.debt.add(moneyFromValue(row.debt, currency));
      dataByPeriod.set(key, current);
    }

    for (const row of orphanRows) {
      const key = bucketOf(row.period_start);
      const current = dataByPeriod.get(key) || { income: zero, expenses: zero, debt: zero };
      current.income = current.income.add(moneyFromValue(row.income, currency));
      dataByPeriod.set(key, current);
    }

    // Build series with all periods in range
    const series: ReportsCashflowResponse["series"] = [];
    const toMoneyValue = (value: Money) => toMoneyDtoSafe(value, currency);
    // NEW-34 footing: each period is rounded to cents once, and totals add the
    // rounded periods, so rows sum to the total and income - expenses = savings.
    const toCents = (value: Money) => new Money(value.toString(), currency);
    const totals = {
      income: Money.zero(currency),
      expenses: Money.zero(currency),
      savings: Money.zero(currency),
      debt: Money.zero(currency),
      savingsRate: 0,
    };
    // NEW-34: averages divide by the periods that have started on the household
    // calendar, and add only those periods, never future ones.
    const elapsed = { periods: 0, income: Money.zero(currency), expenses: Money.zero(currency), savings: Money.zero(currency) };

    for (const key of new Set(bucketKeys(from, to, interval).map(bucketOf))) {
      const raw = dataByPeriod.get(key) || { income: zero, expenses: zero, debt: zero };
      const data = { income: toCents(raw.income), expenses: toCents(raw.expenses), debt: toCents(raw.debt) };

      // NEW-06: net flow = income - expenses; a repayment moves money, it is not spent.
      const savings = data.income.subtract(data.expenses);
      const savingsRateVal = percentOf(savings, data.income, 2);

      series.push({
        periodStart: key,
        periodEnd: key,
        label: bucketLabel(key, interval),
        income: toMoneyValue(data.income),
        expenses: toMoneyValue(data.expenses),
        savings: toMoneyValue(savings),
        savingsRate: savingsRateVal,
        debt: toMoneyValue(data.debt),
      });

      totals.income = totals.income.add(data.income);
      totals.expenses = totals.expenses.add(data.expenses);
      totals.savings = totals.savings.add(savings);
      totals.debt = totals.debt.add(data.debt);
      totals.savingsRate = percentOf(totals.savings, totals.income, 2);
      // The bucket key may precede `from` (it is the month's start): the period
      // has started only once its first day inside the range has.
      if ((key < from ? from : key) <= today) {
        elapsed.periods += 1;
        elapsed.income = elapsed.income.add(data.income);
        elapsed.expenses = elapsed.expenses.add(data.expenses);
        elapsed.savings = elapsed.savings.add(savings);
      }
    }

    const report: ReportsCashflowResponse = {
      range: { from, to, interval, baseCurrency: currency, elapsedPeriods: elapsed.periods },
      elapsedTotals: {
        income: toMoneyValue(elapsed.income),
        expenses: toMoneyValue(elapsed.expenses),
        savings: toMoneyValue(elapsed.savings),
      },
      series,
      totals: {
        income: toMoneyValue(totals.income),
        expenses: toMoneyValue(totals.expenses),
        savings: toMoneyValue(totals.savings),
        debt: toMoneyValue(totals.debt),
        savingsRate: totals.savingsRate,
      },
      metadata: {
        currencyMode: units.has_foreign_currency ? "mixed" : "household",
        baseCurrency: currency,
        generatedAt: new Date().toISOString(),
      },
    };
    return { report, today };
  }
}
