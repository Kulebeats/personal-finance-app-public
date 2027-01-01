/**
 * Composite Report Repository
 *
 * Orchestrates complex reports that aggregate data from multiple domains:
 * - getAnnualReport: annual composite report
 * - getSankey: Sankey diagram data (with helper functions)
 *
 * For financial analytics and projections, see AnalyticsReportRepository:
 * - getFinancialRatios, getDebtAnalysis, getGoalsProgress
 * - getForecast, executeCustomChart
 *
 * MIGRATION STATUS: Split into CompositeReportRepository (orchestration) and
 *                   AnalyticsReportRepository (analytics/projections)
 *
 * @module repositories/reports/CompositeReportRepository
 */

import { db } from "../../db";
import { ConflictError, ForbiddenError } from "../../core/errors";
import { readAccountActor } from "../AccountReadAudience";
import { actualsThrough, householdToday } from "../../services/householdCalendarToday";
import type { TransactionType } from "../../utils/withTransaction";
import { BaseReportRepository } from "./BaseReportRepository";
import { SpendingReportRepository } from "./SpendingReportRepository";
import { CashflowReportRepository } from "./CashflowReportRepository";
import { NetWorthReportRepository } from "./NetWorthReportRepository";
import {
  buildIncomeToExpenseGroups,
  buildAccountToExpenseGroups,
  buildIncomeToCategories,
  checkedSankeyRateSources,
  requireSankeyReportingCurrency,
  type SankeyFilters,
} from "./SankeyHelpers";
import type {
  ReportsAnnualResponse,
  ReportsSankeyResponse,
} from "@shared/reports";
import type { MoneyDto } from "@shared/money";
import { Money, toMoneyDto } from "../../core/money";
import type {
  ReportsAnnualQuery,
  ReportsSankeyQuery,
} from "../../modules/reports/reports.validation";
import type { QueryWithUser } from "./types";
import { footAnnualBreakdown } from "./annualBreakdown";
import { annualNetWorth, compareAnnualFigures, netWorthInPeriod, sameDayInYear } from "./annualComparison";
import { capturedMonthlyChange, latestCapturesByMonth } from "./annualNetWorthCaptures";
import {
  moneyFromDto,
  percentOf,
  toMoneyDtoSafe,
} from "./moneyUtils";

/**
 * Repository for composite/orchestration reports.
 * Uses dependency injection for sub-repositories.
 */
export class CompositeReportRepository extends BaseReportRepository {
  constructor(
    private spending: SpendingReportRepository = new SpendingReportRepository(),
    private cashflow: CashflowReportRepository = new CashflowReportRepository(),
    private netWorth: NetWorthReportRepository = new NetWorthReportRepository()
  ) {
    super();
  }

  // =====================================================================
  // Orchestration Methods
  // =====================================================================

  /**
   * Get annual report (composite)
   * Original: ReportRepository lines 1021-1252
   */
  async getAnnualReport(
    householdId: string,
    query: QueryWithUser<ReportsAnnualQuery>
  ): Promise<ReportsAnnualResponse> {
    const {
      year,
      compareYear,
      scope = "household",
      includePending = false,
      includeTransfers = false,
      userId,
      timezone,
    } = query;

    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    // The totals, their breakdowns and last year's totals count the same rows.
    const countedRows = { includePending, includeTransfers, timezone };

    // The totals, their rows and last year's totals come from one snapshot and one household date, so a
    // write or midnight between two reads cannot pass for a remainder.
    const { baseCurrency, through, cashflowData, incomeBreakdown, expenseBreakdown, previousRange, previousCashflow } =
      await db.transaction(async (tx) => {
        const baseCurrency = await this.getHouseholdCurrency(householdId, tx);
        const today = await householdToday(tx, householdId);
        const through = to < today ? to : today;
        const cashflowQuery = { interval: "month" as const, scope, userId, ...countedRows };
        const cashflowData = await this.cashflow.getCashflow(householdId, { from, to, ...cashflowQuery }, { tx, today });
        const breakdownQuery = { from, to: through, includeOther: true, scope, userId, ...countedRows };
        const incomeBreakdown = await this.spending.getSpendingBreakdown(
          householdId, { ...breakdownQuery, groupBy: "category", type: "income" }, { tx, currency: baseCurrency });
        const expenseBreakdown = await this.spending.getSpendingBreakdown(
          householdId, { ...breakdownQuery, groupBy: "categoryGroup", type: "expense" }, { tx, currency: baseCurrency });
        // An unfinished year is compared with the same days of the other one; a year not begun with nothing.
        const previousRange = compareYear && through >= from
          ? { from: `${compareYear}-01-01`, to: sameDayInYear(compareYear, through) } : undefined;
        const previousCashflow = previousRange
          && await this.cashflow.getCashflow(householdId, { ...previousRange, ...cashflowQuery }, { tx, today });
        return { baseCurrency, through, cashflowData, incomeBreakdown, expenseBreakdown, previousRange, previousCashflow };
      }, { isolationLevel: "repeatable read", accessMode: "read only" });
    const toMoneyValue = (value: Money) => toMoneyDtoSafe(value, baseCurrency);
    // Captures are dated in UTC, so one can be a day ahead of the household: it is not in this report yet.
    const netWorthRange = { from, to: through };
    const netWorthQuery = { ...netWorthRange, interval: "month" as const, scope, userId };
    const { current: netWorthData, previous: previousNetWorth } = previousRange
      ? await this.netWorth.getNetWorthComparison(householdId, netWorthQuery, previousRange)
      : { current: await this.netWorth.getNetWorth(householdId, netWorthQuery), previous: null };
    if (netWorthData.range.baseCurrency !== baseCurrency || (previousNetWorth && previousNetWorth.range.baseCurrency !== baseCurrency)) {
      throw new ConflictError("The household currency changed while this report was being prepared. Try again.");
    }
    // Cashflow counts started household months, including months with no activity.
    // Keep the annual report's minimum divisor for a wholly future year.
    const elapsedMonths = cashflowData.range?.elapsedPeriods;
    const monthsInRange = Math.max(1, elapsedMonths ?? 0);

    const netWorthSeries = netWorthData.series[0]?.data || [];
    const beginningNetWorth = netWorthSeries[0]?.y
      ? moneyFromDto(netWorthSeries[0].y as MoneyDto, baseCurrency)
      : Money.zero(baseCurrency);
    const endingNetWorth =
      netWorthSeries[netWorthSeries.length - 1]?.y
        ? moneyFromDto(
            netWorthSeries[netWorthSeries.length - 1].y as MoneyDto,
            baseCurrency
          )
        : beginningNetWorth;
    const totalNetWorthChange = endingNetWorth.subtract(beginningNetWorth);
    const avgMonthlyNetWorthChange = totalNetWorthChange.divide(monthsInRange);

    // Calculate totals
    const incomeTotal = moneyFromDto(cashflowData.totals.income, baseCurrency);
    const expensesTotal = moneyFromDto(
      cashflowData.totals.expenses,
      baseCurrency
    );
    const savingsTotal = moneyFromDto(
      cashflowData.totals.savings,
      baseCurrency
    );
    const debtTotal = moneyFromDto(cashflowData.totals.debt, baseCurrency);
    const netSavingsTotal = incomeTotal.subtract(expensesTotal);

    const totals = {
      income: toMoneyValue(incomeTotal),
      expenses: toMoneyValue(expensesTotal),
      savingsContributions: toMoneyValue(savingsTotal),
      netSavings: toMoneyValue(netSavingsTotal),
      debtPaid: toMoneyValue(debtTotal),
      netWorth: toMoneyValue(endingNetWorth),
      savingsRate: percentOf(savingsTotal, incomeTotal, 2),
      netSavingsRate: percentOf(netSavingsTotal, incomeTotal, 2),
      totalNetWorthChange: toMoneyValue(totalNetWorthChange),
      avgMonthlyNetWorthChange: toMoneyValue(avgMonthlyNetWorthChange),
    };

    const capturesByMonthStart = latestCapturesByMonth(netWorthData, from, through);
    const monthly = cashflowData.series.map((s, idx) => {
      const prevNetWorth =
        idx > 0 && netWorthSeries[idx - 1]?.y
          ? moneyFromDto(netWorthSeries[idx - 1].y as MoneyDto, baseCurrency)
          : netWorthSeries[0]?.y
          ? moneyFromDto(netWorthSeries[0].y as MoneyDto, baseCurrency)
          : Money.zero(baseCurrency);
      const currNetWorth = netWorthSeries[idx]?.y
        ? moneyFromDto(netWorthSeries[idx].y as MoneyDto, baseCurrency)
        : prevNetWorth;
      const netWorthChange = currNetWorth.subtract(prevNetWorth);
      const capturedChange = capturedMonthlyChange(netWorthData, capturesByMonthStart, s.periodStart, baseCurrency);
      const income = moneyFromDto(s.income, baseCurrency);
      const expenses = moneyFromDto(s.expenses, baseCurrency);
      const netSavings = income.subtract(expenses);
      const netSavingsRate = percentOf(netSavings, income, 2);

      return {
        month: s.label, periodStart: s.periodStart,
        monthIndex: idx,
        income: s.income,
        expenses: s.expenses,
        savingsContributions: s.savings,
        netSavings: toMoneyValue(netSavings),
        savingsRate: s.savingsRate,
        netSavingsRate,
        debtPaid: s.debt,
        netWorthChange: toMoneyValue(netWorthChange),
        capturedNetWorthChange: capturedChange && toMoneyValue(capturedChange),
      };
    });

    // Build cumulative series in the expected format
    let cumulativeIncome = Money.zero(baseCurrency);
    let cumulativeExpenses = Money.zero(baseCurrency);
    let cumulativeSavings = Money.zero(baseCurrency);
    let cumulativeDebt = Money.zero(baseCurrency);

    const incomeData: Array<{ x: string; y: MoneyDto }> = [];
    const expensesData: Array<{ x: string; y: MoneyDto }> = [];
    const savingsData: Array<{ x: string; y: MoneyDto }> = [];
    const debtData: Array<{ x: string; y: MoneyDto }> = [];
    const nwSeriesData: Array<{ x: string; y: MoneyDto }> = [];

    cashflowData.series.forEach((s) => {
      cumulativeIncome = cumulativeIncome.add(
        moneyFromDto(s.income, baseCurrency)
      );
      cumulativeExpenses = cumulativeExpenses.add(
        moneyFromDto(s.expenses, baseCurrency)
      );
      cumulativeSavings = cumulativeSavings.add(
        moneyFromDto(s.savings, baseCurrency)
      );
      cumulativeDebt = cumulativeDebt.add(
        moneyFromDto(s.debt, baseCurrency)
      );

      incomeData.push({ x: s.label, y: toMoneyValue(cumulativeIncome) });
      expensesData.push({ x: s.label, y: toMoneyValue(cumulativeExpenses) });
      savingsData.push({ x: s.label, y: toMoneyValue(cumulativeSavings) });
      debtData.push({ x: s.label, y: toMoneyValue(cumulativeDebt) });
      const capture = capturesByMonthStart.get(s.periodStart);
      if (capture) {
        nwSeriesData.push({ x: s.label, y: toMoneyValue(moneyFromDto(capture.y, baseCurrency)) });
      }
    });

    const cumulativeSeries: Array<{
      id:
        | "Income"
        | "Expenses"
        | "SavingsContributions"
        | "DebtPaid"
        | "NetWorth";
      color?: string;
      data: Array<{ x: string; y: MoneyDto }>;
    }> = [
      { id: "Income", data: incomeData },
      { id: "Expenses", data: expensesData },
      { id: "SavingsContributions", data: savingsData },
      { id: "DebtPaid", data: debtData },
      { id: "NetWorth", data: nwSeriesData },
    ];

    let comparison: ReportsAnnualResponse["comparison"];
    if (previousRange && previousCashflow) {
      const previousIncome = moneyFromDto(previousCashflow.totals.income, baseCurrency);
      const previousExpenses = moneyFromDto(previousCashflow.totals.expenses, baseCurrency);
      comparison = compareAnnualFigures({
        income: incomeTotal, expenses: expensesTotal, savingsContributions: savingsTotal,
        netSavings: netSavingsTotal, debtPaid: debtTotal,
        netWorth: netWorthData.historyCoverage === "current_only" ? null : netWorthInPeriod(netWorthData, netWorthRange, baseCurrency),
      }, {
        income: previousIncome, expenses: previousExpenses,
        savingsContributions: moneyFromDto(previousCashflow.totals.savings, baseCurrency),
        netSavings: previousIncome.subtract(previousExpenses),
        debtPaid: moneyFromDto(previousCashflow.totals.debt, baseCurrency),
        netWorth: previousNetWorth && previousNetWorth.historyCoverage !== "current_only"
          ? netWorthInPeriod(previousNetWorth, previousRange, baseCurrency) : null,
      }, previousRange);
    }

    return {
      year,
      compareYear,
      baseCurrency,
      monthsInRange,
      ...(elapsedMonths !== undefined && { elapsedMonths }),
      totals,
      netWorthInYear: annualNetWorth(netWorthData, netWorthRange, baseCurrency),
      monthly,
      cumulativeSeries,
      comparison,
      breakdown: {
        income: footAnnualBreakdown(incomeBreakdown.items, incomeTotal, baseCurrency),
        expenses: footAnnualBreakdown(expenseBreakdown.items, expensesTotal, baseCurrency),
        savingsContributions: [],
      },
    };
  }

  async getSankey(householdId: string, query: QueryWithUser<ReportsSankeyQuery>): Promise<ReportsSankeyResponse> {
    const { userId } = query;
    if (!userId) throw new ForbiddenError("Report access unavailable");
    return db.transaction(tx => this.readSankey(householdId, query, userId, tx), {
      isolationLevel: "repeatable read", accessMode: "read only",
    });
  }

  private async readSankey(
    householdId: string, query: ReportsSankeyQuery, userId: string, tx: TransactionType,
  ): Promise<ReportsSankeyResponse> {
    const {
      mode = "income_to_expense_groups",
      maxNodes = 10,
      includeSavingsNode = true,
    } = query;

    const { role } = await readAccountActor(tx, householdId, userId, "financial.read");
    const canReadHousehold = role === "owner" || role === "admin";
    const scope = query.scope ?? (canReadHousehold ? "household" : "mine");
    if (scope === "household" && !canReadHousehold) {
      throw new ForbiddenError("Household scope requires admin or owner role");
    }
    const baseCurrency = await requireSankeyReportingCurrency(tx, householdId);
    const filters: SankeyFilters = {
      householdId,
      from: query.from,
      to: await actualsThrough(tx, householdId, query.to),
      baseCurrency,
      scope,
      userId,
      includePending: query.includePending ?? false,
      includeTransfers: query.includeTransfers ?? false,
    };

    const rateSources = await checkedSankeyRateSources(tx, filters);
    await this.assertFxRatesAvailable(householdId, baseCurrency, { ...filters, rateSources }, tx);

    let result: Awaited<ReturnType<typeof buildIncomeToExpenseGroups>>;

    switch (mode) {
      case "income_to_expense_groups":
        result = await buildIncomeToExpenseGroups(
          filters,
          maxNodes,
          includeSavingsNode,
          tx
        );
        break;

      case "account_to_expense_groups":
        result = await buildAccountToExpenseGroups(filters, maxNodes, tx);
        break;

      case "expense_groups_to_categories":
      default:
        result = await buildIncomeToCategories(filters, maxNodes, tx);
        break;
    }

    return {
      range: { from: query.from, to: query.to, baseCurrency },
      mode,
      totals: {
        income: toMoneyDto(result.totalIncome, baseCurrency),
        expenses: toMoneyDto(result.totalExpenses, baseCurrency),
        savings: toMoneyDto(
          result.totalIncome.subtract(result.totalExpenses),
          baseCurrency
        ),
      },
      sankey: {
        nodes: result.nodes.map((n) => ({
          id: n.id, label: n.label, // Codex B2: the chart shows the name, not the id
          nodeColor: n.nodeColor,
          entityType: n.entityType as
            | "categoryGroup"
            | "category"
            | "merchant"
            | "account"
            | "synthetic",
          entityId: n.entityId,
        })),
        links: result.links.map((link) => ({
          ...link,
          value: toMoneyDto(link.value, baseCurrency),
        })),
      },
    };
  }
}

// Singleton instance
export const compositeReportRepository = new CompositeReportRepository();
