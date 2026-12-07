import { sql, type SQL } from "drizzle-orm";
import { providerFlowRateRow } from "../fx/resolvedFxRate";

/** Financial flow dates use the provider's dated observation and inclusive validity. */
export function providerFlowRate(currency: SQL, base: string, date: SQL, observedBy?: SQL) {
  return sql`CASE WHEN ${currency} = ${base}::text THEN 1 ELSE (
    SELECT observation.rate FROM (${providerFlowRateRow(currency, base, date, observedBy)}) observation
  ) END`;
}
