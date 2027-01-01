import { eq, sql, type SQL } from "drizzle-orm";
import { isCurrencyCode } from "@shared/denomination";
import type { ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { accounts, goalContributions, goals, households, transactions } from "@shared/schema";
import { visibleGoalProgressSources } from "../../core/authz/goal-progress-visibility";
import { visibleTransactionPredicate } from "../../core/authz/transaction-visibility";
import { ForbiddenError, ValidationError } from "../../core/errors";
import { Money } from "../../core/money";
import { db } from "../../db";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { actualsThrough } from "../../services/householdCalendarToday";
import { readAccountActor } from "../AccountReadAudience";
import { BaseReportRepository } from "./BaseReportRepository";
import { bookedCashflowCurrency } from "./CashflowSeriesRepository";
import { flowDebtRepayment } from "./flowClassification";
import { footToTotal } from "./footing";
import { percentOf, toMoneyDtoSafe } from "./moneyUtils";
import { SpendingDenominationUnavailable } from "./spendingBreakdownInputs";

type TargetBreakdownQuery = {
  type: "savingsContributions" | "debt";
  from: string;
  to: string;
  scope?: string;
  userId?: string;
  includePending?: boolean;
  categoryId?: string;
  groupId?: string;
};

type TargetAmount<Value> = { id: string; label: string; value: Value };
type MonthlyDebtAmount = TargetAmount<string> & { month_start: string; month_total: string };
type FootedTargets = { total: Money; items: TargetAmount<Money>[] };

function footTargets(
  rows: readonly TargetAmount<string>[],
  currency: string,
  roundedTotal?: Money,
): FootedTargets {
  const values = rows.map(({ value }) => new Money(value, currency));
  const { total, parts } = footToTotal(values, currency, roundedTotal);
  return {
    total,
    items: rows.map(({ id, label }, index) => ({ id, label, value: parts[index] })),
  };
}

function footDebtMonths(rows: readonly MonthlyDebtAmount[], currency: string): FootedTargets {
  const months = new Map<string, { exactTotal: string; accounts: TargetAmount<string>[] }>();
  for (const row of rows) {
    const month = months.get(row.month_start);
    if (month) month.accounts.push(row);
    else months.set(row.month_start, { exactTotal: row.month_total, accounts: [row] });
  }

  const zero = Money.zero(currency);
  let total = zero;
  const accounts = new Map<string, TargetAmount<Money>>();
  for (const month of months.values()) {
    // Cashflow rounds the exact SQL monthly aggregate after adding it to a zero balance.
    const roundedTotal = new Money(zero.add(month.exactTotal).toString(), currency);
    const footed = footTargets(month.accounts, currency, roundedTotal);
    total = total.add(footed.total);
    for (const item of footed.items) {
      const previous = accounts.get(item.id);
      accounts.set(item.id, previous ? { ...item, value: previous.value.add(item.value) } : item);
    }
  }

  const items = [...accounts.values()].sort((a, b) =>
    b.value.amount.comparedTo(a.value.amount) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return { total, items };
}

const flowColumns = {
  type: sql`t.type`,
  isTransferIn: sql`t.is_transfer_in`,
  householdId: sql`t.household_id`,
  accountId: sql`t.account_id`,
  transferAccountId: sql`t.transfer_account_id`,
};

function goalEntries(query: TargetBreakdownQuery, actor: HouseholdContext, countedTo: string): SQL {
  const citationEligible = (id: SQL) => sql`(
    ${id} IS NULL OR EXISTS (
      SELECT 1 FROM ${transactions}
      WHERE ${transactions.id} = ${id}
        AND ${visibleTransactionPredicate(actor)}
        AND ${transactions.isExcludedFromReports} = FALSE
        AND (${query.includePending ?? false}::boolean OR ${transactions.isPending} = FALSE)
        AND NOT EXISTS (
          SELECT 1 FROM ${accounts}
          WHERE ${accounts.id} = ${transactions.accountId} AND ${accounts.hideTransactions} IS TRUE
        )
    )
  )`;

  // Corrections are dated activity in their own right, and carry the
  // eligibility of the original citation even when the reversal is uncited.
  return sql`
    SELECT ${goals.id} AS id, ${goals.name} AS label,
      ${goalContributions.amount} AS amount, ${goalContributions.date} AS rate_date,
      CASE WHEN ${goals.currency} COLLATE "C" ~ '^[A-Za-z]{3}$'
        THEN upper(${goals.currency} COLLATE "C") END AS currency
    FROM ${goals}
    JOIN ${goalContributions} ON ${goalContributions.goalId} = ${goals.id}
    LEFT JOIN ${goalContributions} original ON original.id = ${goalContributions.correctsContributionId}
      AND original.goal_id = ${goals.id} AND original.kind = 'contribution'
    WHERE ${goals.householdId} = ${actor.householdId}::uuid
      AND ${goals.type} = 'save_up'
      AND (${query.scope !== "mine"}::boolean OR ${goals.createdBy} = ${actor.userId}::uuid)
      AND ${goalContributions.date} BETWEEN ${query.from}::date AND ${countedTo}::date
      AND ${visibleGoalProgressSources(actor)}
      AND ${citationEligible(sql`${goalContributions.transactionId}`)}
      AND (${goalContributions.kind} = 'contribution' OR (
        ${goalContributions.kind} = 'correction' AND original.id IS NOT NULL
        AND ${citationEligible(sql`original.transaction_id`)}
      ))
  `;
}

function debtEntries(query: TargetBreakdownQuery, actor: HouseholdContext, countedTo: string): SQL {
  // Keep the cash-flow filters and parent amount. Splits do not add repayment legs.
  return sql`
    SELECT a.id, a.name AS label, t.amount, t.date AS rate_date, ${bookedCashflowCurrency} AS currency
    FROM ${transactions} t
    JOIN ${accounts} a ON a.id = t.account_id AND a.household_id = t.household_id
    WHERE t.household_id = ${actor.householdId}::uuid
      AND t.deleted_at IS NULL
      AND t.is_excluded_from_reports = FALSE
      AND t.date BETWEEN ${query.from}::date AND ${countedTo}::date
      AND (${query.includePending ?? false}::boolean OR t.is_pending = FALSE)
      AND ${flowDebtRepayment(flowColumns)}
      AND (${query.scope !== "mine"}::boolean OR t.owner_user_id = ${actor.userId}::uuid)
      AND (t.is_private = FALSE OR t.owner_user_id = ${actor.userId}::uuid)
      AND (a.is_private = FALSE OR a.owner_user_id = ${actor.userId}::uuid)
      AND a.hide_transactions IS NOT TRUE
  `;
}

class TargetBreakdownRepository extends BaseReportRepository {
  async getBreakdown(householdId: string, query: TargetBreakdownQuery): Promise<ReportsSubcategoryBreakdownResponse> {
    if (query.categoryId !== undefined || query.groupId !== undefined) {
      throw new ValidationError("Category filters apply only to income and expenses.");
    }
    const { type, from, to, userId } = query;
    if (!userId) throw new ForbiddenError("Report access unavailable");

    return db.transaction<ReportsSubcategoryBreakdownResponse>(async (tx) => {
      const actor = await readAccountActor(tx, householdId, userId, "financial.read");
      if (query.scope !== "mine" && actor.role !== "owner" && actor.role !== "admin") {
        throw new ForbiddenError("Household scope requires admin or owner role");
      }

      const [household] = await tx.select({ currency: households.currency }).from(households)
        .where(eq(households.id, householdId)).limit(1);
      const currency = household?.currency?.toUpperCase();
      if (!isCurrencyCode(currency)) throw new SpendingDenominationUnavailable();

      const countedTo = await actualsThrough(tx, householdId, to);
      const isSavings = type === "savingsContributions";
      const entries = isSavings ? goalEntries(query, actor, countedTo) : debtEntries(query, actor, countedTo);
      const rateSources = sql`SELECT currency, rate_date FROM (${entries}) entries`;

      const { rows: [units] } = await tx.execute<{ has_unknown_unit: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM (${rateSources}) needed WHERE currency IS NULL) AS has_unknown_unit
      `);
      if (!units || units.has_unknown_unit) throw new SpendingDenominationUnavailable();

      await this.assertFxRatesAvailable(householdId, currency, { from, to: countedTo, rateSources }, tx);
      const fx = this.buildFxRateExpr(sql`entry.currency`, currency, sql`entry.rate_date`, { householdId });
      let footed: FootedTargets;
      if (isSavings) {
        const { rows } = await tx.execute<TargetAmount<string>>(sql`
          SELECT entry.id, entry.label, SUM(entry.amount * ${fx}) AS value
          FROM (${entries}) entry
          GROUP BY entry.id, entry.label
          ORDER BY value DESC, entry.id
        `);
        footed = footTargets(rows, currency);
      } else {
        const { rows } = await tx.execute<MonthlyDebtAmount>(sql`
          WITH account_months AS (
            SELECT entry.id, entry.label, SUM(entry.amount * ${fx}) AS value,
              to_char(date_trunc('month', entry.rate_date::timestamp), 'YYYY-MM-DD') AS month_start
            FROM (${entries}) entry
            GROUP BY entry.id, entry.label, month_start
          )
          SELECT id, label, value, month_start,
            SUM(value) OVER (PARTITION BY month_start) AS month_total
          FROM account_months
          ORDER BY month_start, id
        `);
        footed = footDebtMonths(rows, currency);
      }
      return {
        range: { from, to, currency },
        type,
        groupedBy: isSavings ? "goal" : "liabilityAccount",
        total: toMoneyDtoSafe(footed.total, currency),
        items: footed.items.map(({ id, label, value }) => ({
          id,
          label,
          value: toMoneyDtoSafe(value, currency),
          percent: percentOf(value, footed.total),
        })),
      };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }
}

export const targetBreakdownRepository = new TargetBreakdownRepository();
