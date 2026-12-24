/**
 * Cashflow Report Repository
 *
 * Handles cashflow-related analytics:
 * - getCashflow: income vs expenses over time
 * - getIncome: income report
 * - getSavingsRate: savings rate over time
 * - getExpenseClassification: fixed/variable/discretionary
 *
 * Forecast and budget comparison operations are in separate files.
 *
 * @module repositories/reports/CashflowReportRepository
 */

import { db } from "../../db";
import { sql } from "drizzle-orm";
import {
  transactions,
  transactionSplits,
  categories,
  accounts,
} from "@shared/schema";
import { shiftCalendarDate } from "@shared/household-calendar";
import { Money } from "../../core/money";
import type { TransactionType } from "../../utils/withTransaction";
import { bookedCashflowCurrency, CashflowSeriesRepository } from "./CashflowSeriesRepository";
import type {
  ReportsCashflowResponse,
  ReportsIncomeResponse,
  ReportsSavingsRateResponse,
} from "@shared/reports";
import type {
  ReportsCashflowQuery,
  ReportsIncomeQuery,
  ReportsSavingsRateQuery,
} from "../../modules/reports/reports.validation";
import type { QueryWithUser } from "./types";
import {
  moneyFromDto,
  moneyFromValue,
  percentOf,
  toMoneyDtoSafe,
} from "./moneyUtils";
import {
  generateForecast,
  toForecastSeriesPoint,
  type CategoryAverageInput,
} from "../../core/calculations/cashflow";

// Re-export split modules
export {
  getActiveRecurringRules,
  getBudgetsForHousehold,
} from "./CashflowForecastRepository";
export {
  CashflowBudgetComparisonRepository,
  cashflowBudgetComparisonRepository,
} from "./CashflowBudgetComparisonRepository";

// ISSUE-RPT-005 FIX: Define proper types for raw SQL query results
interface CategoryMonthlyRow {
  category_id: string | null;
  category_name: string | null;
  month: string;
  total: string | null;
}

/**
 * Repository for cashflow analytics.
 */
export class CashflowReportRepository extends CashflowSeriesRepository {
  /**
   * Get income report
   */
  async getIncome(
    householdId: string,
    query: QueryWithUser<ReportsIncomeQuery>,
  ): Promise<ReportsIncomeResponse> {
    const cashflow = await this.getCashflow(householdId, query);

    return {
      range: cashflow.range,
      series: cashflow.series.map((s) => ({
        label: s.label,
        income: s.income,
        expenses: s.expenses,
        net: s.savings,
      })),
      totals: {
        income: cashflow.totals.income,
        expenses: cashflow.totals.expenses,
        net: cashflow.totals.savings,
      },
    };
  }

  /**
   * Get savings rate over time
   */
  async getSavingsRate(
    householdId: string,
    query: QueryWithUser<ReportsSavingsRateQuery>,
  ): Promise<ReportsSavingsRateResponse> {
    const cashflow = await this.getCashflow(householdId, {
      ...query,
      interval: query.interval || "month",
    });

    return {
      range: {
        ...cashflow.range,
        interval: (query.interval || "month") as "week" | "month",
      },
      series: cashflow.series.map((s) => ({
        periodStart: s.periodStart,
        periodEnd: s.periodEnd,
        label: s.label,
        savingsRate: s.savingsRate,
        income: s.income,
        expenses: s.expenses,
        savings: s.savings,
      })),
    };
  }

  /**
   * Get expense classification (fixed vs variable vs discretionary)
   */
  async getExpenseClassification(
    householdId: string,
    query: { from: string; to: string; scope?: string; userId: string },
  ) {
    const { from, to, scope = "household", userId } = query;
    const currency = await this.getHouseholdCurrency(householdId);
    const currencyExpr = this.buildCurrencyExpr(currency);
    const fxRateExpr = this.buildFxRateExpr(currencyExpr, currency, sql`t.date`, { householdId });

    // SCP-321: fail closed before aggregating. The guard checks the rows the
    // monthly query reads (A-24): pending included, hidden accounts and other
    // types left out, so an excluded row can never 422 the report.
    await this.assertFxRatesAvailable(householdId, currency, {
      from,
      to,
      includePending: true,
      scope,
      userId,
      transactionFilter: sql`t.type = 'expense'`,
    });

    // Import SpendingReportRepository to get breakdown
    const { SpendingReportRepository } = await import("./SpendingReportRepository");
    const spendingRepo = new SpendingReportRepository();

    const breakdown = await spendingRepo.getSpendingBreakdown(householdId, {
      from,
      to,
      groupBy: "category",
      type: "expense",
      scope: scope as "household" | "mine",
      userId,
    });

    // Get monthly amounts per category
    const monthlyQuery = await db.execute(sql`
      SELECT
        c.id as category_id,
        c.name as category_name,
        DATE_TRUNC('month', t.date) as month,
        COALESCE(SUM(ABS(COALESCE(ts.amount, t.amount))::numeric * ${fxRateExpr}), 0) as total
      FROM ${transactions} t
      LEFT JOIN ${transactionSplits} ts ON ts.transaction_id = t.id
      LEFT JOIN ${categories} c ON c.id = COALESCE(ts.category_id, t.category_id)
      JOIN ${accounts} a ON a.id = t.account_id
      WHERE t.household_id = ${householdId}::uuid
        AND t.deleted_at IS NULL
        AND t.is_excluded_from_reports = FALSE
        AND t.date >= ${from}::date
        AND t.date <= ${to}::date
        AND t.type = 'expense'
        AND (${scope}::text = 'household' OR t.owner_user_id = ${userId}::uuid)
        -- Same visibility as the breakdown and getCashflow: another member's
        -- private rows must not move this user's labels.
        AND (t.is_private = FALSE OR t.owner_user_id = ${userId}::uuid)
        AND (a.is_private = FALSE OR a.owner_user_id = ${userId}::uuid)
        AND (a.hide_transactions = FALSE OR a.hide_transactions IS NULL)
      GROUP BY c.id, c.name, DATE_TRUNC('month', t.date)
      ORDER BY c.id, month
    `);

    // REPORTS-MONEY-001 FIX: Build monthly amounts for classification algorithm
    // Note: classifyExpense needs numeric values for statistical analysis (CV calculation)
    // but we use Money.toNumber() safely here as it's for variance analysis, not display
    const categoryMonthlyAmounts = new Map<string, number[]>();
    for (const row of monthlyQuery.rows as unknown as CategoryMonthlyRow[]) {
      const catId = row.category_id || "uncategorized";
      const amounts = categoryMonthlyAmounts.get(catId) || [];
      try {
        // Parse as Money first to ensure proper decimal handling, then convert for stats
        const moneyValue = moneyFromValue(row.total, currency);
        amounts.push(moneyValue.toNumber());
      } catch {
        amounts.push(0);
      }
      categoryMonthlyAmounts.set(catId, amounts);
    }

    const { classifyExpense } = await import("../../utils/forecasting");

    const classification = {
      fixed: {
        amount: Money.zero(currency),
        percent: 0,
        categories: [] as Array<{ id: string; name: string; amount: Money }>,
      },
      variable: {
        amount: Money.zero(currency),
        percent: 0,
        categories: [] as Array<{ id: string; name: string; amount: Money }>,
      },
      discretionary: {
        amount: Money.zero(currency),
        percent: 0,
        categories: [] as Array<{ id: string; name: string; amount: Money }>,
      },
    };

    for (const item of breakdown.items) {
      const amounts = categoryMonthlyAmounts.get(item.entityId) || [];
      const type = classifyExpense(amounts);

      const itemValue = moneyFromDto(item.value, currency);
      classification[type].amount = classification[type].amount.add(itemValue);
      classification[type].categories.push({
        id: item.entityId,
        name: item.label,
        amount: itemValue,
      });
    }

    const total = classification.fixed.amount
      .add(classification.variable.amount)
      .add(classification.discretionary.amount);

    const totalCategories =
      classification.fixed.categories.length +
      classification.variable.categories.length +
      classification.discretionary.categories.length;

    const toMoneyValue = (value: Money) => toMoneyDtoSafe(value, currency);

    return {
      range: { from, to, currency },
      total: toMoneyValue(total),
      classification: {
        fixed: {
          amount: toMoneyValue(classification.fixed.amount),
          percent: percentOf(classification.fixed.amount, total, 2),
          categories: classification.fixed.categories.map((c) => ({
            ...c,
            amount: toMoneyValue(c.amount),
          })),
        },
        variable: {
          amount: toMoneyValue(classification.variable.amount),
          percent: percentOf(classification.variable.amount, total, 2),
          categories: classification.variable.categories.map((c) => ({
            ...c,
            amount: toMoneyValue(c.amount),
          })),
        },
        discretionary: {
          amount: toMoneyValue(classification.discretionary.amount),
          percent: percentOf(classification.discretionary.amount, total, 2),
          categories: classification.discretionary.categories.map((c) => ({
            ...c,
            amount: toMoneyValue(c.amount),
          })),
        },
      },
      accuracy: {
        score: 100,
        totalCategories,
        highConfidenceCount: totalCategories,
        threshold: 0.8,
      },
    };
  }

  /**
   * Get cashflow with optional forecast
   */
  async getCashflowWithForecast(
    householdId: string,
    query: QueryWithUser<ReportsCashflowQuery>,
  ): Promise<ReportsCashflowResponse> {
    if (!query.includeForecast || query.interval !== "month") {
      return this.getCashflow(householdId, query);
    }

    const { actuals, categoryAverages } = await db.transaction(async tx => {
      const actuals = await this.readCashflow(tx, householdId, query);
      // The actual series counts its started prefix once, including months with no activity.
      const monthCount = actuals.range.elapsedPeriods ?? 0;
      const firstUnstartedMonth = actuals.series[monthCount];
      const categoryAverages = query.userId && monthCount > 0
        ? await this.getCategoryAverages(tx, householdId, query.userId, {
          from: query.from,
          to: firstUnstartedMonth ? shiftCalendarDate(firstUnstartedMonth.periodStart, -1) : query.to,
          monthCount,
          currency: actuals.range.baseCurrency,
        })
        : [];
      return { actuals, categoryAverages };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });

    const currency = actuals.range.baseCurrency;
    const forecastMonths = query.forecastMonths ?? 3;

    const toDate = new Date(query.to + "T00:00:00Z");
    const forecastStart = new Date(toDate);
    forecastStart.setUTCDate(1);
    forecastStart.setUTCMonth(forecastStart.getUTCMonth() + 1);
    const forecastStartStr = forecastStart.toISOString().split("T")[0];

    const { getActiveRecurringRules, getBudgetsForHousehold } = await import(
      "./CashflowForecastRepository"
    );

    const [recurringRules, budgetData] = await Promise.all([
      getActiveRecurringRules(householdId, query.userId, currency),
      getBudgetsForHousehold(householdId),
    ]);

    const forecast = generateForecast(
      {
        horizonMonths: forecastMonths,
        baseCurrency: currency,
        startDate: forecastStartStr,
      },
      recurringRules,
      budgetData,
      categoryAverages,
    );

    const forecastSeries = forecast.points.map((p) =>
      toForecastSeriesPoint(p, currency),
    );

    return {
      ...actuals,
      series: [...actuals.series, ...forecastSeries],
      metadata: {
        currencyMode: actuals.metadata?.currencyMode ?? "household",
        baseCurrency: currency,
        generatedAt: new Date().toISOString(),
        forecastConfig: {
          enabled: true,
          horizonMonths: forecastMonths,
          dataSourcesUsed: forecast.dataSourcesUsed,
        },
      },
    };
  }

  /**
   * Category averages for the fallback forecast, over rows the reader may see (FIN-01 / OPS-005).
   */
  private async getCategoryAverages(
    tx: TransactionType,
    householdId: string,
    userId: string,
    { from, to, monthCount, currency }: { from: string; to: string; monthCount: number; currency: string },
  ): Promise<CategoryAverageInput[]> {
    const fxRateExpr = this.buildFxRateExpr(bookedCashflowCurrency, currency, sql`t.date`, { householdId });

    // Forecast history includes pending rows and hidden accounts the reader may see.
    const historyEntries = sql`
      FROM ${transactions} t
      JOIN ${categories} c ON c.id = t.category_id AND c.household_id = t.household_id
      JOIN ${accounts} a ON a.id = t.account_id AND a.household_id = t.household_id
      WHERE t.household_id = ${householdId}::uuid
        AND t.deleted_at IS NULL
        AND t.is_excluded_from_reports = FALSE
        AND t.date >= ${from}::date
        AND t.date <= ${to}::date
        AND t.type IN ('income', 'expense')
        AND (t.is_private = FALSE OR t.owner_user_id = ${userId}::uuid)
        AND (a.is_private = FALSE OR a.owner_user_id = ${userId}::uuid)
    `;
    const rateSources = sql`
      SELECT ${bookedCashflowCurrency} AS currency, t.date AS rate_date
      ${historyEntries}
    `;
    await this.readCashflowUnits(tx, currency, rateSources);
    await this.assertFxRatesAvailable(householdId, currency, { from, to, rateSources }, tx);

    const result = await tx.execute<{
      category_id: string;
      category_name: string;
      type: CategoryAverageInput["type"];
      total: string | null;
    }>(sql`
      SELECT
        c.id as category_id,
        c.name as category_name,
        t.type,
        SUM(ABS(t.amount)::numeric * ${fxRateExpr}) as total
      ${historyEntries}
      GROUP BY c.id, c.name, t.type
    `);

    return (result.rows || []).map((row) => {
      const total = new Money(String(row.total || "0"), currency);
      const monthlyAvg = total.divide(monthCount);

      return {
        categoryId: row.category_id,
        categoryName: row.category_name || "Unknown",
        type: row.type,
        monthlyAverage: monthlyAvg.toString(),
        currency,
      };
    });
  }

  /**
   * Get budget vs actual spending comparison
   * @deprecated Use cashflowBudgetComparisonRepository.getBudgetComparison instead
   */
  async getBudgetComparison(
    ...args: Parameters<
      import("./CashflowBudgetComparisonRepository").CashflowBudgetComparisonRepository["getBudgetComparison"]
    >
  ) {
    const { cashflowBudgetComparisonRepository } = await import(
      "./CashflowBudgetComparisonRepository"
    );
    return cashflowBudgetComparisonRepository.getBudgetComparison(...args);
  }
}

// Singleton instance
export const cashflowReportRepository = new CashflowReportRepository();
