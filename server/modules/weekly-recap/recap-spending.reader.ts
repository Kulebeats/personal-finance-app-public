import { sql } from "drizzle-orm";
import { accounts, categories, categoryGroups, transactions, transactionSplits } from "@shared/schema";
import type { SpendingData } from "@shared/weekly-recap";
import type { MoneyDto } from "@shared/money";
import { visibleTransactionPredicate } from "../../core/authz/transaction-visibility";
import { CalculationError } from "../../core/calculations/errors";
import { Money, roundMoney } from "../../core/money";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { buildDatedFlowFxRateExpr } from "../../repositories/reports/fxRateExpr";

export type DigestSpendGroup = {
  current: boolean;
  id: string | null;
  label: string;
  amount: string;
  total: string;
  missing: boolean;
  summary_only?: boolean;
  unknown_unit?: boolean;
  invalid_amount?: boolean;
};

/** Price the booked parent once. Splits can supply category detail only when they reconcile. */
export function digestSpendingQuery(actor: HouseholdContext, from: string, to: string, currency: string) {
  const rate = buildDatedFlowFxRateExpr(sql`unit`, currency.toUpperCase(), sql`on_date`, {
    householdId: actor.householdId, nullOnMissing: true,
  });
  return sql`
    WITH visible_parents AS (
      SELECT ${transactions.id} AS transaction_id, ${transactions.categoryId} AS category_id,
        ${transactions.date} AS on_date, ${transactions.date} >= ${from}::date AS current, ${transactions.amount} AS amount,
        CASE WHEN ${transactions.currency} COLLATE "C" ~ '^[A-Za-z]{3}$'
          THEN upper(${transactions.currency} COLLATE "C") END AS unit
      FROM ${transactions}
      INNER JOIN ${accounts} ON ${accounts.id} = ${transactions.accountId}
        AND ${accounts.householdId} = ${transactions.householdId}
      WHERE ${visibleTransactionPredicate(actor)} AND ${transactions.date} BETWEEN (${from}::date - 7) AND ${to}::date
        AND ${transactions.type} = 'expense' AND ${transactions.isPending} = false
        AND ${transactions.isExcludedFromReports} = false AND ${accounts.hideTransactions} IS NOT TRUE
    ), priced_parents AS (
      SELECT *, ${rate} AS rate FROM visible_parents
    ), totals AS (
      SELECT current, SUM(amount * rate) AS total, bool_or(rate IS NULL) AS missing,
        bool_or(unit IS NULL) AS unknown_unit,
        bool_or(amount::text IN ('NaN', 'Infinity', '-Infinity')) AS invalid_amount
      FROM priced_parents GROUP BY current
    ), unproven_splits AS (
      SELECT p.transaction_id FROM priced_parents p
      JOIN ${transactionSplits} s ON s.transaction_id = p.transaction_id
      WHERE p.current
      GROUP BY p.transaction_id, p.amount
      HAVING SUM(s.amount) IS DISTINCT FROM p.amount
        OR bool_or(s.amount::text IN ('NaN', 'Infinity', '-Infinity'))
    ), category_entries AS (
      SELECT COALESCE(s.category_id, p.category_id) AS category_id, COALESCE(s.amount, p.amount) * p.rate AS amount
      FROM priced_parents p LEFT JOIN ${transactionSplits} s ON s.transaction_id = p.transaction_id
      WHERE p.current AND NOT EXISTS (SELECT 1 FROM unproven_splits)
    ), grouped AS (
      SELECT CASE WHEN ${categoryGroups.id} IS NOT NULL THEN ${categories.id} END AS id,
        CASE WHEN ${categoryGroups.id} IS NOT NULL THEN ${categories.name} ELSE 'Uncategorized' END AS label,
        SUM(entry.amount) AS amount
      FROM category_entries entry
      LEFT JOIN ${categories} ON ${categories.id} = entry.category_id
        AND ${categories.householdId} = ${actor.householdId} AND ${categories.deletedAt} IS NULL
      LEFT JOIN ${categoryGroups} ON ${categoryGroups.id} = ${categories.groupId}
        AND ${categoryGroups.householdId} = ${actor.householdId}
      GROUP BY 1, 2
    ), ranked AS (
      SELECT *, row_number() OVER (ORDER BY amount DESC, label, id) AS rank FROM grouped
    )
    SELECT totals.current, ranked.id, COALESCE(ranked.label, '') AS label,
      COALESCE(ranked.amount, 0)::text AS amount, totals.total::text, totals.missing,
      totals.unknown_unit, totals.invalid_amount, ranked.rank IS NULL AS summary_only
    FROM totals LEFT JOIN ranked ON totals.current AND ranked.rank <= 5
    ORDER BY totals.current DESC, ranked.rank
  `;
}

export function formatDigestSpending(groups: DigestSpendGroup[], currency: string): SpendingData {
  if (!/^[A-Za-z]{3}$/.test(currency) || groups.some(row => row.unknown_unit)) {
    throw new CalculationError("INVALID_CURRENCY");
  }
  if (groups.some(row => row.invalid_amount)) throw new CalculationError("INVALID_MONEY");
  if (groups.some(row => row.missing)) throw new CalculationError("MISSING_FX_RATE");
  const rows = groups.filter(row => row.current);
  const { currency: denomination = currency, maximumFractionDigits: precision = 2 } =
    new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions();
  const rounded = (amount: string) => new Money(roundMoney(amount, precision), denomination);
  const total = rounded(rows[0]?.total ?? "0");
  const previous = rounded(groups.find(row => !row.current)?.total ?? "0");
  const exactAmount = (money: Money): MoneyDto => ({
    amount: money.amount.toFixed(precision),
    currency: money.currency,
  });
  return {
    total: total.toNumber(),
    totalMoney: exactAmount(total),
    hasData: rows.length > 0,
    trend: [],
    changePercent: previous.amount.gt(0) ? total.amount.minus(previous.amount).div(previous.amount).times(100).toDecimalPlaces(2).toNumber() : null,
    topCategories: rows.filter(row => !row.summary_only).map(row => {
      const amount = rounded(row.amount);
      return {
        categoryId: row.id ?? "uncategorized",
        name: row.label,
        amount: amount.toNumber(),
        amountMoney: exactAmount(amount),
        percent: total.isZero() ? 0 : amount.amount.div(total.amount).times(100).toDecimalPlaces(2).toNumber(),
      };
    }),
  };
}
