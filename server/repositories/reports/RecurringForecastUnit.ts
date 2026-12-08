/**
 * A recurring rule's forecast amount in the report currency (Astra A-10).
 *
 * A rule's amount is in its proven unit (`verifiedCurrency`), not in whatever
 * the household currency is now. A rule in another unit is converted once, at
 * the trusted dated rate for the report's existing date, today in UTC: the
 * household's own override valid on it, else a provider observation valid on
 * it (`resolvedDatedFlowFxRate`, the resolver the report actuals use for each
 * transaction's date). A forecast month lies in the future, where no rate is
 * observed yet, so today is the latest date a trusted rate can exist for; the
 * legacy carry-forward mirror is never read. With no rate the forecast fails
 * closed with MISSING_FX_RATE, never a rate of 1. A rule with no proven unit
 * keeps the household-unit assumption in this report.
 *
 * @module repositories/reports/RecurringForecastUnit
 */
import { sql } from "drizzle-orm";
import { db } from "../../db";
import { Money } from "../../core/money";
import { CalculationError } from "../../core/calculations/errors";
import type { VisibleRecurringRule } from "../../services/recurring/RecurringDenomination";
import { resolvedDatedFlowFxRate } from "../fx/resolvedFxRate";

type RateRow = { rate: string | null; onDate: string };

/** The forecast's conversion date: today in UTC, as this report has always used. */
const FORECAST_RATE_DATE = sql`((transaction_timestamp() AT TIME ZONE 'UTC')::date)`;

/** Only these rules reach a forecast total, so only their units need a rate. */
function isCounted(rule: VisibleRecurringRule): boolean {
  return rule.isActive && !rule.isPaused && (rule.type === "income" || rule.type === "expense");
}

/** Today's trusted rate from `unit` to `currency`; a missing rate fails closed. */
async function readRate(householdId: string, unit: string, currency: string): Promise<string> {
  const rate = resolvedDatedFlowFxRate(householdId, sql`${unit}::text`, currency, FORECAST_RATE_DATE);
  const result = await db.execute<RateRow>(sql`SELECT (${rate})::text AS "rate", ${FORECAST_RATE_DATE}::text AS "onDate"`);
  const row = result.rows[0];
  if (!row?.rate) {
    throw new CalculationError("MISSING_FX_RATE", { from: unit, to: currency, date: row?.onDate },
      `Exchange rate unavailable for ${unit} -> ${currency} on ${row?.onDate}`);
  }
  return row.rate;
}

/**
 * Each rule's amount in `currency`, keyed by rule id. A counted rule in a
 * foreign unit with no rate throws MISSING_FX_RATE.
 */
export async function recurringAmountsIn(
  householdId: string,
  rules: readonly VisibleRecurringRule[],
  currency: string,
): Promise<ReadonlyMap<string, string>> {
  const unitOf = (rule: VisibleRecurringRule) => rule.verifiedCurrency ?? currency;
  const foreign = Array.from(new Set(rules.filter(isCounted).map(unitOf).filter((unit) => unit !== currency)));
  const rates = new Map<string, string>();
  for (const unit of foreign) rates.set(unit, await readRate(householdId, unit, currency));

  const amounts = new Map<string, string>();
  for (const rule of rules) {
    const unit = unitOf(rule);
    const rate = unit === currency ? undefined : rates.get(unit);
    if (unit !== currency && rate === undefined) continue; // Not counted: never summed.
    const converted = rate === undefined ? new Money(rule.amount, unit) : new Money(rule.amount, unit).multiply(rate);
    amounts.set(rule.id, converted.toFullString());
  }
  return amounts;
}
