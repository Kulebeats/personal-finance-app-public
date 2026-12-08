/**
 * Shared FX rate SQL expressions for report repositories.
 *
 * Single source of truth for the per-row rate lookup used by report
 * aggregation queries and by the pre-aggregation guard
 * (`BaseReportRepository.assertFxRatesAvailable`).
 *
 * Dated flows use the household's own eligible override or a valid provider
 * observation. The legacy FX adapter also serves existing valuation callers.
 *
 * Every aggregate embedding a dated-flow expression must first run
 * `assertFxRatesAvailable` for the same range so a missing rate is a typed 422.
 * If a row ever slips past the guard, the default expression fails the whole
 * statement rather than dropping or mis-converting that row. With
 * `nullOnMissing`, a missing rate yields NULL — for row-by-row callers that
 * convert in JS and fail closed per row (net-worth snapshots). Never embed a
 * nullOnMissing expression inside a SQL aggregate.
 *
 * @module repositories/reports/fxRateExpr
 */

import { sql, type SQL } from "drizzle-orm";
import { resolvedDatedFlowFxRate, resolvedFxRate } from "../fx/resolvedFxRate";

// FIN-06: the resolution itself is shared with Budgets and the transaction
// summary; it lives in repositories/fx/resolvedFxRate.
export { resolvedFxRate };

/**
 * Build the SQL expression resolving a row's FX rate to the base currency.
 *
 * @param currencyExpr - SQL expression yielding the row's effective currency
 * @param baseCurrency - Household base currency code
 * @param dateExpr - Optional SQL expression bounding the rate lookup
 * @param options - `householdId`: the household whose manual rates apply;
 *                  `nullOnMissing`: yield NULL when no usable rate matches,
 *                  so row-by-row JS callers can fail closed per row
 */
export function buildFxRateExpr(
  currencyExpr: SQL,
  baseCurrency: string,
  dateExpr: SQL | undefined,
  options: { householdId: string; nullOnMissing?: boolean },
): SQL {
  return withMissingRate(
    currencyExpr, baseCurrency, resolvedFxRate(options.householdId, currencyExpr, baseCurrency, dateExpr),
    options.nullOnMissing,
  );
}

/**
 * The dated-flow counterpart of buildFxRateExpr: the household's eligible
 * override, else an in-date provider observation, never the legacy mirror.
 * `observedBy` excludes evidence recorded after that instant.
 */
export function buildDatedFlowFxRateExpr(
  currency: SQL,
  base: string,
  date: SQL,
  options: { householdId: string; nullOnMissing?: boolean; observedBy?: SQL },
): SQL {
  const rate = resolvedDatedFlowFxRate(options.householdId, currency, base, date, options.observedBy);
  return withMissingRate(currency, base, rate, options.nullOnMissing);
}

function withMissingRate(currencyExpr: SQL, baseCurrency: string, rate: SQL, nullOnMissing?: boolean): SQL {
  // The cast of a non-numeric text only runs when no rate exists, and fails the
  // statement naming the pair. It replaces the old silent COALESCE(rate, 1).
  const required = sql`COALESCE(${rate}, ('MISSING_FX_RATE ' || ${currencyExpr} || ' -> ' || ${baseCurrency}::text)::numeric)`;
  return sql`CASE
    WHEN ${currencyExpr} = ${baseCurrency}::text THEN 1
    ELSE ${nullOnMissing ? rate : required}
  END`;
}
