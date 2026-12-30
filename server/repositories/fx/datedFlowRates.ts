import { sql } from "drizzle-orm";
import { db } from "../../db";
import { resolvedDatedFlowFxRate } from "./resolvedFxRate";

/**
 * The rate to `base` for each currency on one day, from the resolver reports use:
 * the household's own rate first, then a provider observation valid that day.
 * A currency with no eligible rate is absent.
 */
export async function readDatedFlowRates(
  currencies: readonly string[], base: string, householdId: string, date: string,
): Promise<ReadonlyMap<string, string>> {
  if (currencies.length === 0) return new Map();
  const wanted = sql.join([...new Set(currencies)].map(currency => sql`(${currency}::text)`), sql`, `);
  const { rows } = await db.execute<{ currency: string; rate: string | null }>(sql`
    SELECT wanted.currency, ${resolvedDatedFlowFxRate(householdId, sql`wanted.currency`, base, sql`${date}::date`)}::text AS rate
    FROM (VALUES ${wanted}) wanted(currency)`);
  return new Map(rows.flatMap(({ currency, rate }): Array<[string, string]> => rate === null ? [] : [[currency, rate]]));
}
