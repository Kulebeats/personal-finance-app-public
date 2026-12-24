import { and, eq, sql } from "drizzle-orm";
import { accounts, budgets, budgetPeriods, categories, transactions, transactionSplits } from "@shared/schema";
import { db } from "../db";
import { readableMembershipPredicate, visibleTransactionPredicate } from "../core/authz/transaction-visibility";
import { BudgetDenominationUnavailable } from "../core/money/budget-denomination";
import { linkedRefundCtes } from "./linkedRefundCredits";
import { readBudgetRecognitionDate } from "./BudgetReadContext";
import { getMonthEnd, getMonthStart, parseMonthFromDate } from "../utils/dateUtils";

type CategoryLimit = { categoryId: string; categoryName: string; amount: string; currency: string; spent: string; missingConversion: boolean; invalidRefund: boolean };

/** Read limits and their visible posted allocations from one database snapshot.
 * Spend stays in its own currency here: foreign spend is refused, never converted. */
export async function readCurrentCategoryBudgetLimits(householdId: string, userId: string, currency: string, from?: string, to?: string) {
  const actor = { householdId, userId, role: "member" as const };
  return db.transaction(async tx => {
    const recognitionDate = await readBudgetRecognitionDate(tx, householdId, { kind: "actor", actor });
    if (!recognitionDate) return [];
    const { year, month } = parseMonthFromDate(recognitionDate);
    const first = from ?? getMonthStart(year, month);
    const last = to ?? getMonthEnd(year, month);
    const visible = visibleTransactionPredicate(actor);
    const counted = and(visible, eq(transactions.isPending, false), sql`${transactions.status} IS DISTINCT FROM 'pending'`,
      eq(transactions.isExcludedFromBudget, false), eq(transactions.isExcludedFromReports, false),
      sql`exists(SELECT 1 FROM ${accounts} WHERE ${accounts.id}=${transactions.accountId}
        AND ${accounts.hideTransactions}=false AND ${accounts.isArchived}=false)`);
    const result = await tx.execute<CategoryLimit>(sql`
      WITH limits AS (
        SELECT b.id, b.category_id, c.name, coalesce(p.budget_amount, b.amount) AS amount, coalesce(p.currency,b.currency) AS currency
        FROM ${budgets} b JOIN ${categories} c ON c.id=b.category_id AND c.household_id=b.household_id
        LEFT JOIN ${budgetPeriods} p ON p.budget_id=b.id AND p.start_date=${first} AND p.end_date=${last}
        WHERE b.household_id=${householdId} AND b.is_active AND coalesce(p.budget_amount,b.amount) IS NOT NULL
          AND ${readableMembershipPredicate(actor)}
      ), visible_parents AS (
        SELECT ${transactions.id} AS id, ${transactions.categoryId} AS category_id, ${transactions.amount} AS amount,
          ${transactions.currency} AS currency
        FROM ${transactions}
        WHERE ${counted} AND ${transactions.type}='expense' AND ${transactions.date} BETWEEN ${first} AND ${last}
          AND ${transactions.date}<=${recognitionDate}::date
      ), ${linkedRefundCtes({ visible, counted, recognitionDate })}, allocations AS (
        SELECT CASE WHEN s.id IS NULL THEN p.category_id ELSE s.category_id END AS category_id, p.currency,
          coalesce(s.amount, p.amount)-coalesce(CASE WHEN s.id IS NULL THEN r.amount ELSE sr.amount END, 0) AS amount,
          r.parent_id IS NOT NULL AS refunded
        FROM visible_parents p
        LEFT JOIN ${transactionSplits} s ON s.transaction_id=p.id
        LEFT JOIN refund_credits r ON r.parent_id=p.id
        LEFT JOIN split_credits sr ON sr.split_id=s.id
      )
      SELECT l.category_id AS "categoryId", l.name AS "categoryName", l.amount::text, l.currency,
        coalesce(sum(a.amount) FILTER (WHERE a.currency=${currency}),0)::text AS spent,
        coalesce(bool_or(a.amount<>0 AND a.currency IS DISTINCT FROM ${currency}),false) AS "missingConversion",
        coalesce(bool_or(a.refunded AND (a.amount<0 OR a.amount='NaN'::numeric)),false) AS "invalidRefund"
      FROM limits l LEFT JOIN allocations a ON a.category_id=l.category_id
      GROUP BY l.id,l.category_id,l.name,l.amount,l.currency ORDER BY l.id
    `);
    if (result.rows.some(row => row.missingConversion || row.invalidRefund)) throw new BudgetDenominationUnavailable();
    return result.rows;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
