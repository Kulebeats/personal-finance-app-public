import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { householdFxRateOverrides as own, providerFxQuotes as quotes } from "@shared/schema";
import { isCurrencyCode } from "@shared/denomination";
import type { db } from "../db";
import { Money } from "../core/money";

type ReadTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** `provider` naming the household's own rate (R12.1) in the evidence and in the publication proof. */
export const HOUSEHOLD_RATE = "household";
type Quote = Pick<typeof quotes.$inferSelect, "id" | "fromCurrency" | "toCurrency" | "rate" | "effectiveDate" | "validThrough">
  & { provider: string; quotedAt: Date | null };

/** The household's own rate covering the date, else (explicit 0017 dependency) a provider's same-day
 * observation; the separately approved flow carry window is not a balance valuation policy.
 * `selected_quotes` in AccountWealthPublication chooses the same rows. */
export async function readAccountValuationQuotes(
  tx: ReadTransaction, currencies: string[], base: unknown, asOf: Date, householdId: string,
): Promise<Quote[]> {
  if (!isCurrencyCode(base)) return [];
  const foreign = Array.from(new Set(currencies.filter(value => isCurrencyCode(value) && value !== base)));
  if (!foreign.length) return [];
  const date = asOf.toISOString().slice(0, 10);
  // SQL errors propagate. Missing schema or aborted reads are not missing rates.
  const ownRates = await tx.selectDistinctOn([own.fromCurrency], {
    id: own.id, fromCurrency: own.fromCurrency, toCurrency: own.toCurrency, rate: own.rate,
    effectiveDate: own.effectiveDate, validThrough: own.validThrough,
  }).from(own).where(and(
    eq(own.householdId, householdId), inArray(own.fromCurrency, foreign), eq(own.toCurrency, base),
    lte(own.effectiveDate, date), gte(own.validThrough, date),
  )).orderBy(own.fromCurrency, desc(own.effectiveDate));
  const providers = await tx.selectDistinctOn([quotes.fromCurrency]).from(quotes).where(and(
    inArray(quotes.fromCurrency, foreign), eq(quotes.toCurrency, base),
    eq(quotes.effectiveDate, date), gte(quotes.validThrough, date), lte(quotes.quotedAt, asOf),
  )).orderBy(quotes.fromCurrency, desc(quotes.quotedAt), asc(quotes.provider));
  const covered = new Set(ownRates.map(row => row.fromCurrency));
  return [...ownRates.map(row => ({ ...row, provider: HOUSEHOLD_RATE, quotedAt: null })),
    ...providers.filter(row => !covered.has(row.fromCurrency))]
    .sort((a, b) => (a.fromCurrency < b.fromCurrency ? -1 : 1));
}

/** A provider's figure is evidence only on its own day, and only once it was quoted. */
function isSameDayObservation(row: Quote, date: string, asOf: Date): boolean {
  const quoted = row.quotedAt instanceof Date ? row.quotedAt : new Date(NaN);
  return ["yahoo_finance", "exchangerate_api"].includes(row.provider) && row.effectiveDate === date
    && Number.isFinite(quoted.getTime()) && quoted <= asOf && quoted.toISOString().slice(0, 10) === date;
}

/** Validate selected evidence independently; keep its decimal through valuation. */
export function accountValuationRates(rows: Quote[], base: string, asOf: Date): ReadonlyMap<string, string> {
  const date = asOf.toISOString().slice(0, 10), result = new Map<string, string>();
  for (const row of rows) {
    if (!isCurrencyCode(row.fromCurrency) || row.toCurrency !== base || row.fromCurrency === base || row.validThrough < date ||
        !(row.provider === HOUSEHOLD_RATE ? row.effectiveDate <= date : isSameDayObservation(row, date, asOf))) continue;
    try {
      const rate = new Money(row.rate);
      if (rate.amount.isFinite() && !rate.isZero() && !rate.isNegative()) result.set(row.fromCurrency, row.rate);
    } catch { /* A malformed stored rate is unsupported evidence, not rate 1. */ }
  }
  return result;
}

export function accountQuoteProof(rows: Quote[]) {
  return rows.map(row => ({ id: row.id, from: row.fromCurrency, to: row.toCurrency, provider: row.provider,
    rate: row.rate, quotedAt: row.quotedAt, effectiveDate: row.effectiveDate, validThrough: row.validThrough }));
}
