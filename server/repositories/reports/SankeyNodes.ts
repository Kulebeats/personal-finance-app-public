import { sql, and, eq, gte, lte, isNull, or } from "drizzle-orm";
import { transactions, accounts, households } from "@shared/schema";
import { HttpError } from "../../core/errors";
import type { TransactionType } from "../../utils/withTransaction";
import { Money } from "../../core/money";
import { moneyFromValue } from "./moneyUtils";
import { toCents } from "./footing";
import { flowExpense, flowIncome } from "./flowClassification";

export interface SankeyFilters {
  householdId: string;
  from: string;
  to: string;
  baseCurrency: string;
  scope: "household" | "mine";
  userId?: string;
  includePending: boolean;
  includeTransfers: boolean;
}

export interface SankeyNode {
  id: string;
  label?: string;
  nodeColor?: string;
  entityType?:
    | "categoryGroup"
    | "category"
    | "merchant"
    | "account"
    | "synthetic";
  entityId?: string;
}

export interface SankeyLink {
  source: string;
  target: string;
  value: Money;
  meta?: { entityType?: string; entityId?: string };
}

export interface TransactionRow {
  amountBase: string | number | null;
}

export interface GroupTotal {
  name: string;
  color: string | null;
  total: Money;
}

export interface CategoryTotal {
  name: string;
  color: string | null;
  groupId: string;
  groupName: string;
  total: Money;
}

export function buildSankeyBaseConditions(filters: SankeyFilters) {
  const conditions = [
    eq(transactions.householdId, filters.householdId),
    eq(accounts.householdId, filters.householdId),
    isNull(accounts.deletedAt),
    eq(transactions.isExcludedFromReports, false),
    isNull(transactions.deletedAt),
    gte(transactions.date, filters.from),
    lte(transactions.date, filters.to),
    or(eq(accounts.hideTransactions, false), isNull(accounts.hideTransactions)),
    // NEW-14: split transactions are read, not dropped; expense queries join
    // their split rows (splitAllocation.ts), income totals use the parent.
  ];

  if (filters.scope === "mine" && filters.userId) {
    conditions.push(eq(transactions.ownerUserId, filters.userId));
  }

  if (!filters.includePending) {
    conditions.push(eq(transactions.isPending, false));
  }

  if (filters.userId) {
    conditions.push(
      or(eq(accounts.isPrivate, false), eq(accounts.ownerUserId, filters.userId))
    );
    conditions.push(
      or(
        eq(transactions.isPrivate, false),
        eq(transactions.ownerUserId, filters.userId)
      )
    );
  }

  return conditions;
}

// NEW-06: the shared flow rule; a transfer touching a liability (a card
// repayment) is never income or expense, even with includeTransfers on.
const sankeyFlowCols = {
  type: sql`${transactions.type}`, isTransferIn: sql`${transactions.isTransferIn}`,
  householdId: sql`${transactions.householdId}`,
  accountId: sql`${transactions.accountId}`, transferAccountId: sql`${transactions.transferAccountId}`,
};

export class SankeyCurrencyUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "FINANCIAL_DATA_UNAVAILABLE";

  constructor() {
    super("Sankey report currency is unavailable for this selection.");
  }
}

const currencyCodePattern = "^[A-Za-z]{3}$";
const currencyCode = new RegExp(currencyCodePattern);
export const sankeyBookedCurrency = sql<string | null>`upper(${transactions.currency} COLLATE "C")`;

export async function requireSankeyReportingCurrency(tx: TransactionType, householdId: string): Promise<string> {
  const [household] = await tx.select({ currency: households.currency })
    .from(households).where(eq(households.id, householdId)).limit(1);
  const currency = household?.currency;
  if (!currency || !currencyCode.test(currency)) throw new SankeyCurrencyUnavailable();
  return currency.toUpperCase();
}

/** One parent supplies the denomination and date for every allocation. */
export async function checkedSankeyRateSources(tx: TransactionType, filters: SankeyFilters) {
  const rateSources = sql`
    SELECT ${sankeyBookedCurrency} AS currency, ${transactions.date} AS rate_date,
           ${transactions.currency} AS booked_currency
    FROM ${transactions}
    LEFT JOIN ${accounts} ON ${eq(accounts.id, transactions.accountId)}
    WHERE ${and(
      ...buildSankeyBaseConditions(filters),
      or(getIncomeTypeCondition(filters.includeTransfers), getExpenseTypeCondition(filters.includeTransfers)),
    )}
  `;
  const { rows } = await tx.execute(sql`
    SELECT 1 FROM (${rateSources}) AS sankey_sources
    WHERE booked_currency IS NULL OR booked_currency COLLATE "C" !~ ${currencyCodePattern}
    LIMIT 1
  `);
  if (rows.length > 0) throw new SankeyCurrencyUnavailable();
  return rateSources;
}

export function getIncomeTypeCondition(includeTransfers: boolean) {
  return flowIncome(sankeyFlowCols, includeTransfers);
}

export function getExpenseTypeCondition(includeTransfers: boolean) {
  return flowExpense(sankeyFlowCols, includeTransfers);
}

export function calculateTotalIncome(
  rows: TransactionRow[],
  baseCurrency: string
): Money {
  return toCents(rows.reduce(
    (sum, row) => sum.add(moneyFromValue(row.amountBase, baseCurrency)),
    Money.zero(baseCurrency)
  ), baseCurrency);
}
