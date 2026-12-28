/**
 * A recurring rule's forecast amount in the report currency (Astra A-10).
 *
 * A rule's amount is in its proven unit (`verifiedCurrency`), not in whatever
 * the household currency is now. A rule in another unit is converted once, at
 * the trusted dated rate for today on the household's own calendar (NEW-15),
 * not UTC's: the household's own override valid on it, else a provider
 * observation valid on it (`resolvedDatedFlowFxRate`, the resolver the report actuals use for each
 * transaction's date). A forecast month lies in the future, where no rate is
 * observed yet, so today is the latest date a trusted rate can exist for; the
 * legacy carry-forward mirror is never read. With no rate the forecast fails
 * closed with MISSING_FX_RATE, never a rate of 1. A rule with no proven unit
 * has no amount here (FIN-05): the forecast leaves it out and says how many.
 *
 * @module repositories/reports/RecurringForecastUnit
 */
import { sql } from "drizzle-orm";
import { db } from "../../db";
import { Money } from "../../core/money";
import { CalculationError } from "../../core/calculations/errors";
import type { VisibleRecurringRule } from "../../services/recurring/RecurringDenomination";
import { resolvedDatedFlowFxRate } from "../fx/resolvedFxRate";
import { householdToday } from "../../services/householdCalendarToday";

type RateRow = { rate: string | null };

/** Only these rules reach a forecast total, so only their units need a rate. */
function isCounted(rule: VisibleRecurringRule): boolean {
  return rule.isActive && !rule.isPaused && (rule.type === "income" || rule.type === "expense");
}

/** The trusted rate from `unit` to `currency` on `onDate`; a missing rate fails closed. */
async function readRate(householdId: string, unit: string, currency: string, onDate: string): Promise<string> {
  const rate = resolvedDatedFlowFxRate(householdId, sql`${unit}::text`, currency, sql`${onDate}::date`);
  const result = await db.execute<RateRow>(sql`SELECT (${rate})::text AS "rate"`);
  const row = result.rows[0];
  if (!row?.rate) {
    throw new CalculationError("MISSING_FX_RATE", { from: unit, to: currency, date: onDate },
      `Exchange rate unavailable for ${unit} -> ${currency} on ${onDate}`);
  }
  return row.rate;
}

/** Rules due within the forecast months that it leaves out, because no unit was ever proven for them. */
export function countUnconfirmedRules(rules: readonly VisibleRecurringRule[], horizon: { from: string; to: string }): number {
  return rules.filter((rule) => isCounted(rule) && rule.verifiedCurrency === null
    && rule.nextDueDate <= horizon.to && (!rule.endDate || rule.endDate >= horizon.from)).length;
}

/**
 * Each proven rule's amount in `currency`, keyed by rule id. A counted rule in
 * a foreign unit with no rate throws MISSING_FX_RATE.
 */
export async function recurringAmountsIn(
  householdId: string,
  rules: readonly VisibleRecurringRule[],
  currency: string,
): Promise<ReadonlyMap<string, string>> {
  const foreign = Array.from(new Set(rules.filter(isCounted)
    .flatMap(({ verifiedCurrency: unit }) => (unit !== null && unit !== currency ? [unit] : []))));
  const rates = new Map<string, string>();
  const onDate = foreign.length ? await householdToday(db, householdId) : "";
  for (const unit of foreign) rates.set(unit, await readRate(householdId, unit, currency, onDate));

  const amounts = new Map<string, string>();
  for (const rule of rules) {
    const unit = rule.verifiedCurrency;
    if (unit === null) continue;
    const rate = unit === currency ? undefined : rates.get(unit);
    if (unit !== currency && rate === undefined) continue; // Not counted: never summed.
    const converted = rate === undefined ? new Money(rule.amount, unit) : new Money(rule.amount, unit).multiply(rate);
    amounts.set(rule.id, converted.toFullString());
  }
  return amounts;
}
