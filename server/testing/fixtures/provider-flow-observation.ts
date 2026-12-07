import type { providerFxQuotes } from "@shared/schema";

type Quote = Pick<typeof providerFxQuotes.$inferInsert, "id" | "fromCurrency" | "rate" | "effectiveDate" | "validThrough">;
type Fixture = Omit<Quote, "validThrough"> & { validThrough?: string; toCurrency?: string; quotedTime?: string };

/** A synthetic provider observation with an explicit, bounded date window. */
export function providerFlowObservation({
  id, fromCurrency, rate, effectiveDate, validThrough = effectiveDate, toCurrency = "ZMW", quotedTime = "00:00:00",
}: Fixture): typeof providerFxQuotes.$inferInsert {
  const observedAt = new Date(`${effectiveDate}T${quotedTime}Z`);
  return {
    id, fromCurrency, toCurrency, rate, effectiveDate, validThrough, provider: "yahoo_finance",
    quotedAt: observedAt, recordedAt: observedAt,
  };
}
