/**
 * Dated-flow FX resolution shared by Reports, Budgets and the transaction
 * summary. A valid household override takes precedence over an eligible
 * provider observation. Legacy valuation callers use a separate lookup.
 *
 * @module repositories/fx/resolvedFxRate
 */

import { sql, type SQL } from "drizzle-orm";
import { fxRates, householdFxRateOverrides, providerFxQuotes as quotes } from "@shared/schema";

/** The base currency as a bound code or an SQL expression yielding one. */
export type FxBaseCurrency = string | SQL;

function onDateOf(dateExpr?: SQL): SQL {
  return dateExpr ?? sql`(transaction_timestamp() AT TIME ZONE 'UTC')::date`;
}

function householdRateRow(
  householdId: string, currencyExpr: SQL, baseCurrency: FxBaseCurrency, onDate: SQL, observedBy?: SQL,
): SQL {
  return sql`SELECT hfx_own.id, hfx_own.rate::numeric AS rate
     FROM ${householdFxRateOverrides} hfx_own
     WHERE hfx_own.household_id = ${householdId}::uuid
       AND hfx_own.from_currency = ${currencyExpr}
       AND hfx_own.to_currency = ${baseCurrency}::text
       AND hfx_own.effective_date <= ${onDate}
       AND hfx_own.valid_through >= ${onDate}
       ${observedBy ? sql`AND hfx_own.recorded_at <= ${observedBy}` : sql``}
     ORDER BY hfx_own.effective_date DESC
     LIMIT 1`;
}

function sharedRateRow(currencyExpr: SQL, baseCurrency: FxBaseCurrency, dateExpr?: SQL): SQL {
  const sharedDateClause = dateExpr ? sql`AND hfx_shared.date <= ${dateExpr}` : sql``;
  // fx_rates has no unique (from, to, date): the lower id breaks a same-day
  // tie, as in the investments datedRateRow.
  return sql`SELECT hfx_shared.id, hfx_shared.rate::numeric AS rate
     FROM ${fxRates} hfx_shared
     WHERE hfx_shared.from_currency = ${currencyExpr}
       AND hfx_shared.to_currency = ${baseCurrency}::text
       ${sharedDateClause}
     ORDER BY hfx_shared.date DESC, hfx_shared.id ASC
     LIMIT 1`;
}

function positiveRate(rate: SQL): SQL {
  // PostgreSQL numeric sorts NaN above Infinity, so > 0 alone accepts NaN.
  return sql`CASE WHEN ${rate} > 0 AND ${rate} < 'Infinity'::numeric THEN ${rate} END`;
}

/**
 * The legacy rate lookup retained by valuation and other existing callers.
 *
 * @param householdId - The household whose own manual rates may apply
 * @param currencyExpr - SQL expression yielding the source currency
 * @param baseCurrency - Target (household base) currency
 * @param dateExpr - SQL expression for the conversion date; when absent, the
 *                   household rate must be valid today and the latest shared
 *                   rate applies
 */
export function resolvedFxRate(
  householdId: string,
  currencyExpr: SQL,
  baseCurrency: FxBaseCurrency,
  dateExpr?: SQL,
): SQL {
  const own = householdRateRow(householdId, currencyExpr, baseCurrency, onDateOf(dateExpr));
  const shared = sharedRateRow(currencyExpr, baseCurrency, dateExpr);
  return sql`(SELECT ${positiveRate(sql`selected.rate`)} FROM (
    SELECT COALESCE((SELECT own.rate FROM (${own}) own), (SELECT shared.rate FROM (${shared}) shared)) AS rate
  ) selected)`;
}

/** The eligible observation and its durable identity, in provider order. */
export function providerFlowRateRow(currency: SQL, base: FxBaseCurrency, date: SQL, observedBy?: SQL): SQL {
  return sql`SELECT ${quotes.id}, ${quotes.rate} FROM ${quotes}
    WHERE ${quotes.fromCurrency} = ${currency} AND ${quotes.toCurrency} = ${base}::text
      AND ${quotes.effectiveDate} <= ${date} AND ${quotes.validThrough} >= ${date}
      ${observedBy ? sql`AND ${quotes.quotedAt} <= ${observedBy} AND ${quotes.recordedAt} <= ${observedBy}` : sql``}
    ORDER BY ${quotes.effectiveDate} DESC, ${quotes.quotedAt} DESC, ${quotes.provider}
    LIMIT 1`;
}

/**
 * A dated-flow rate with at most one source ID, for lateral joins and locks.
 * `observedBy` excludes evidence recorded after that instant (Thandi's cutoff).
 */
export function resolvedFxRateSource(
  householdId: string,
  currencyExpr: SQL,
  baseCurrency: FxBaseCurrency,
  dateExpr: SQL,
  observedBy?: SQL,
): SQL {
  const own = householdRateRow(householdId, currencyExpr, baseCurrency, dateExpr, observedBy);
  const provider = providerFlowRateRow(currencyExpr, baseCurrency, dateExpr, observedBy);
  return sql`(SELECT usable.rate,
    CASE WHEN usable.rate IS NOT NULL THEN own.id END AS override_id,
    CASE WHEN usable.rate IS NOT NULL THEN provider.id END AS provider_quote_id
    FROM (SELECT 1) seed
    LEFT JOIN LATERAL (${own}) own ON true
    LEFT JOIN LATERAL (${provider}) provider ON own.id IS NULL
    CROSS JOIN LATERAL (SELECT ${positiveRate(sql`COALESCE(own.rate, provider.rate)`)} AS rate) usable)`;
}

export function resolvedDatedFlowFxRate(
  householdId: string,
  currency: SQL,
  base: FxBaseCurrency,
  date: SQL,
  observedBy?: SQL,
): SQL {
  return sql`(SELECT chosen.rate FROM ${resolvedFxRateSource(householdId, currency, base, date, observedBy)} chosen)`;
}
