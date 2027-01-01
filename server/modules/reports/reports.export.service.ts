import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db";
import { dataExports } from "@shared/schema";
import { isCurrencyCode } from "@shared/denomination";
import { exportService } from "../../services/ExportService";
import { CsvNumeric, csvMoney, type CsvDecimal } from "../../core/csv";
import { AccountFinancialDataUnavailable } from "../../repositories/AccountReadAudience";
import {
  cashflowReportRepository,
  cashflowBudgetComparisonRepository,
  spendingReportRepository,
  netWorthReportRepository,
} from "../../repositories/reports";
import { moneyFromDto, percentOf, sumMoneyDto } from "../../repositories/reports/moneyUtils";
import {
  validateDateRange,
  type ExportReportInput,
} from "./reports.validation";
import type { ReportScope } from "./reports.types";
import type { TransactionType } from "../../utils/withTransaction";
import { buildTransactionCsvData } from "./transactionCsvData";
import type { MoneyDto } from "@shared/money";
import type {
  ReportsExportItem,
  ReportsExportsResponse,
  ReportsCashflowResponse,
} from "@shared/reports";

type ExportListOptions = {
  householdId: string;
  userId: string;
  includeHousehold: boolean;
  status?: "pending" | "completed" | "failed";
  limit?: number;
};

type ExportDataResult = {
  rows: Record<string, unknown>[];
  columns?: string[];
  fileName: string;
  transactionIds?: string[];
};

/**
 * A cashflow series point as consumed during export. The optional `confidence`
 * bounds are only present on forecast points (getCashflowWithForecast); they are
 * absent on plain actuals, hence the optional members.
 */
type CashflowExportPoint = ReportsCashflowResponse["series"][number] & {
  confidence?: {
    income?: { low?: MoneyDto; high?: MoneyDto };
    expenses?: { low?: MoneyDto; high?: MoneyDto };
    savings?: { low?: MoneyDto; high?: MoneyDto };
    level?: number;
  };
};

type NetWorthColumn = "netWorth" | "assets" | "liabilities";
const netWorthColumns = new Map<string, NetWorthColumn>([
  ["Net Worth", "netWorth"], ["Assets", "assets"], ["Liabilities", "liabilities"],
]);

function netWorthCsvMoney(value: MoneyDto | null | undefined, currency: string): CsvDecimal {
  const amount = value?.amount;
  if (value?.currency !== currency || typeof amount !== "string" || amount.trim() !== amount || !CsvNumeric.isNumeric(amount)) {
    throw new AccountFinancialDataUnavailable();
  }
  return csvMoney({ amount, currency });
}

const toIsoDate = (value?: Date | string | null) => {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().split("T")[0]!;
  return value;
};

const toIsoDateTime = (value?: Date | string | null) => {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString();
  return value;
};

/** Merchant view identities record the creator's visible selection. A missing
 * key, including in a legacy SQL NULL parameters value, keeps the broad audience. */
export function reportExportAudience(userId: string, includeHousehold: boolean) {
  const creator = eq(dataExports.userId, userId);
  return includeHousehold
    ? sql`(${creator} OR ${dataExports.exportType} <> 'spending' OR (${dataExports.parameters}->'merchantViewIds') IS NULL)`
    : creator;
}

export const toExportItem = (
  row: typeof dataExports.$inferSelect,
  requesterId: string,
): ReportsExportItem => {
  const isCreator = requesterId === row.userId;
  return {
    id: row.id,
    userId: row.userId,
    householdId: row.householdId,
    exportType: row.exportType,
    fileFormat: row.fileFormat,
    fileUrl: row.fileUrl ?? undefined,
    dateRangeStart: toIsoDate(row.dateRangeStart),
    dateRangeEnd: toIsoDate(row.dateRangeEnd),
    recordCount: isCreator ? row.recordCount ?? null : null,
    // The saved selectors and count reflect the creator's visibility.
    parameters: isCreator ? row.parameters as Record<string, unknown> | null : null,
    status: row.status || "pending",
    createdAt: toIsoDateTime(row.createdAt),
  };
};

export class ReportsExportService {
  async listExports(
    options: ExportListOptions,
    tx?: TransactionType,
  ): Promise<ReportsExportsResponse> {
    const {
      householdId,
      userId,
      includeHousehold,
      status,
      limit = 25,
    } = options;

    const conditions = [eq(dataExports.householdId, householdId), reportExportAudience(userId, includeHousehold)];
    if (status) conditions.push(eq(dataExports.status, status));

    const rows = await (tx ?? db)
      .select()
      .from(dataExports)
      .where(and(...conditions))
      .orderBy(desc(dataExports.createdAt))
      .limit(limit);

    return { exports: rows.map(row => toExportItem(row, userId)) };
  }

  async generateExportFile(
    householdId: string,
    userId: string,
    scope: ReportScope,
    input: ExportReportInput,
    tx?: TransactionType,
    budgetRecognitionDate?: string,
  ): Promise<{ content: string; fileName: string; recordCount: number; transactionIds?: string[] }> {
    validateDateRange(input.startDate, input.endDate);
    const exportData = await this.buildExportData(
      householdId,
      userId,
      scope,
      input,
      tx,
      budgetRecognitionDate,
    );

    if (input.format !== "csv") {
      throw new Error("Only CSV exports are supported");
    }

    const content = exportService.generateCsv(
      exportData.rows,
      exportData.columns,
    );
    return { content, fileName: exportData.fileName, recordCount: exportData.rows.length, transactionIds: exportData.transactionIds };
  }

  private async buildExportData(
    householdId: string,
    userId: string,
    scope: ReportScope,
    input: ExportReportInput,
    tx?: TransactionType,
    budgetRecognitionDate?: string,
  ): Promise<ExportDataResult> {
    const from = input.startDate;
    const to = input.endDate;

    switch (input.reportType) {
      case "spending": {
        const groupBy = input.groupBy ?? "categoryGroup";
        const merchantViewIds = input.merchantViewIds;
        const isMerchantView = merchantViewIds !== undefined;
        const breakdown = await spendingReportRepository.getSpendingBreakdown(
          householdId,
          {
            from,
            to,
            groupBy,
            limit: isMerchantView ? input.limit : 200,
            includeOther: !isMerchantView,
            type: "expense",
            scope,
            userId,
            includePending: input.includePending,
            includeTransfers: isMerchantView ? false : input.includeTransfers,
            merchantId: isMerchantView ? undefined : input.merchantId,
            categoryGroupId: isMerchantView ? undefined : input.categoryGroupId,
          },
        );

        let items = breakdown.items;
        if (merchantViewIds !== undefined) {
          // Use the same ranked result as the table, and honor only identities
          // present in the requesting actor's authoritative breakdown.
          const byId = new Map(items.map((item) => [item.id, item] as const));
          items = Array.from(new Set(merchantViewIds)).flatMap((id) => {
            const item = byId.get(id);
            return item ? [item] : [];
          });
        }
        const selectedTotal = isMerchantView && input.merchantViewPercentBase === "selected"
          ? sumMoneyDto(items.map((item) => item.value), breakdown.range.baseCurrency)
          : undefined;
        const rows = items.map((item) => ({
          groupBy,
          label: item.label,
          amount: csvMoney(item.value),
          currency: item.value.currency,
          percent: selectedTotal
            ? percentOf(moneyFromDto(item.value, selectedTotal.currency), selectedTotal, 2)
            : Number(item.percent.toFixed(2)),
        }));

        return {
          rows,
          columns: ["groupBy", "label", "amount", "currency", "percent"],
          fileName: `spending_${from}_${to}.csv`,
        };
      }
      case "cashflow": {
        // Check if forecast is requested
        const includeForecast = input.includeForecast ?? false;
        const forecastMonths = input.forecastMonths ?? 3;

        // Use forecast endpoint if requested, otherwise standard cashflow
        let cashflowData;
        if (includeForecast && input.interval === "month") {
          cashflowData = await cashflowReportRepository.getCashflowWithForecast(
            householdId,
            {
              from,
              to,
              interval: "month",
              scope,
              userId,
              includePending: input.includePending,
              includeTransfers: input.includeTransfers,
              merchantId: input.merchantId,
              includeForecast,
              forecastMonths,
            },
          );
        } else {
          cashflowData = await cashflowReportRepository.getCashflow(
            householdId,
            {
              from,
              to,
              interval: input.interval ?? "month",
              scope,
              userId,
              includePending: input.includePending,
              includeTransfers: input.includeTransfers,
              merchantId: input.merchantId,
            },
          );
        }

        // Named in the file only when the forecast leaves something out (FIN-05).
        const leftOut = cashflowData.metadata?.forecastConfig?.unconfirmedRecurringCount;

        // Build rows with forecast indicator and confidence (if available)
        const rows = cashflowData.series.map((item: CashflowExportPoint) => {
          const baseRow = {
            periodStart: item.periodStart,
            periodEnd: item.periodEnd,
            income: csvMoney(item.income),
            expenses: csvMoney(item.expenses),
            savings: csvMoney(item.savings),
            debt: csvMoney(item.debt),
            savingsRate: Number(item.savingsRate.toFixed(2)),
            currency: item.income.currency,
            dataType: item.isForecast ? "forecast" : "actual",
            ...(leftOut && item.isForecast ? { recurringItemsLeftOut: leftOut } : {}),
          };

          // Add confidence intervals if present
          if (item.confidence) {
            return {
              ...baseRow,
              incomeLow: csvMoney(item.confidence.income?.low),
              incomeHigh: csvMoney(item.confidence.income?.high),
              expensesLow: csvMoney(item.confidence.expenses?.low),
              expensesHigh: csvMoney(item.confidence.expenses?.high),
              savingsLow: csvMoney(item.confidence.savings?.low),
              savingsHigh: csvMoney(item.confidence.savings?.high),
              confidenceLevel: item.confidence.level,
            };
          }

          return baseRow;
        });

        // Build columns - include confidence columns if forecast data has them
        const hasConfidence =
          includeForecast &&
          cashflowData.series.some((s: CashflowExportPoint) => s.confidence);
        const baseColumns = [
          "periodStart",
          "periodEnd",
          "income",
          "expenses",
          "savings",
          "debt",
          "savingsRate",
          "currency",
          "dataType",
        ];
        const confidenceColumns = hasConfidence
          ? [
              "incomeLow",
              "incomeHigh",
              "expensesLow",
              "expensesHigh",
              "savingsLow",
              "savingsHigh",
              "confidenceLevel",
            ]
          : [];

        const fileNameSuffix = includeForecast ? "_with_forecast" : "";
        return {
          rows,
          columns: [...baseColumns, ...confidenceColumns, ...(leftOut ? ["recurringItemsLeftOut"] : [])],
          fileName: `cashflow${fileNameSuffix}_${from}_${to}.csv`,
        };
      }
      case "budget": {
        const comparison =
          await cashflowBudgetComparisonRepository.getBudgetComparison(
            householdId,
            {
              from,
              to,
              interval: input.interval ?? "month",
              scope,
              userId,
            },
            budgetRecognitionDate,
          );

        const rows = comparison.comparison.map((item) => ({
          period: item.period,
          category: item.categoryName,
          budgeted: csvMoney(item.budgeted),
          actual: csvMoney(item.actual),
          variance: csvMoney(item.variance),
          variancePercent: item.variancePercent,
          status: item.status,
          currency: item.budgeted.currency,
        }));

        return {
          rows,
          columns: [
            "period",
            "category",
            "budgeted",
            "actual",
            "variance",
            "variancePercent",
            "status",
            "currency",
          ],
          fileName: `budget_comparison_${from}_${to}.csv`,
        };
      }
      case "networth": {
        const netWorth = await netWorthReportRepository.getNetWorth(
          householdId,
          {
            from,
            to,
            interval: input.interval === "day" ? "day" : "month",
            scope,
            userId,
          },
        );

        const currency = netWorth.range?.baseCurrency;
        if (netWorth.incomplete === true || netWorth.omittedValuations?.length ||
          !isCurrencyCode(currency) || currency.length !== 3 || !Array.isArray(netWorth.series)) {
          throw new AccountFinancialDataUnavailable();
        }

        const required = new Set<NetWorthColumn>(netWorth.historyCoverage === "snapshots"
          ? ["netWorth", "assets", "liabilities"] : ["netWorth"]);
        type NetWorthRow = { date: string; currency: string } & Partial<Record<NetWorthColumn, CsvDecimal>>;
        const rowsByDate = new Map<string, NetWorthRow>();

        for (const series of netWorth.series) {
          const column = netWorthColumns.get(series?.id ?? "");
          if (!column) continue;
          if (!Array.isArray(series.data)) throw new AccountFinancialDataUnavailable();
          required.add(column);
          for (const point of series.data) {
            if (typeof point?.x !== "string" || !point.x) throw new AccountFinancialDataUnavailable();
            const row: NetWorthRow = rowsByDate.get(point.x) ?? { date: point.x, currency };
            row[column] = netWorthCsvMoney(point.y, currency);
            rowsByDate.set(point.x, row);
          }
        }

        const rows = Array.from(rowsByDate.values());
        const requiredColumns = [...required];
        if (!rows.length || rows.some(row => requiredColumns.some(column => row[column] === undefined))) {
          throw new AccountFinancialDataUnavailable();
        }
        rows.sort((a, b) => a.date.localeCompare(b.date));

        return {
          rows,
          columns: ["date", "netWorth", "assets", "liabilities", "currency"],
          fileName: `networth_${from}_${to}.csv`,
        };
      }
      case "transactions": {
        return buildTransactionCsvData(householdId, userId, scope, input, tx);
      }
      default:
        throw new Error("Unsupported export type");
    }
  }
}

export const reportsExportService = new ReportsExportService();
