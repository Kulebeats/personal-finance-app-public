/**
 * Calculation Engine - FX Rate Repository
 *
 * Data access for FX rates (Drizzle). Split out of fxRates.ts to keep that
 * file under the Rule 2 LOC limit; fxRates.ts re-exports everything here, so
 * importers keep using "./fxRates". Pure move: no lookup or fallback changes.
 *
 * @module core/calculations/currency/fx-rate-repository
 */

import { eq, and, desc, lte } from "drizzle-orm";
import { readLatestFxRates } from "./latest-rates-query";
import { toSafeNumber } from "../helpers";
import type { RateDay } from "../../../services/householdCalendarToday";
import type { db } from "../../../db";
import type { fxRates } from "@shared/schema";

/**
 * FX rate data structure
 */
export interface FXRate {
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  date: string;
  source: string;
}

// ============================================================================
// Repository Interface
// ============================================================================

/**
 * Data access interface for FX rates.
 * Services should depend on this interface, not the implementation.
 */
export interface FXRateRepository {
  getLatestRate(from: string, to: string): Promise<FXRate | null>;
  getRateForDate(
    from: string,
    to: string,
    date: string
  ): Promise<FXRate | null>;
  getMostRecentRateBefore(
    from: string,
    to: string,
    date: string
  ): Promise<FXRate | null>;
  /** R12: the household's own manual rate first, then the shared row. */
  getLatestRates(
    fromCurrencies: string[],
    to: string,
    householdId: string,
    day?: RateDay
  ): Promise<Map<string, number>>;
}

/**
 * Creates an FX rate repository using Drizzle ORM.
 *
 * @param database - Drizzle database instance
 * @param fxRatesTable - The fxRates table schema
 * @returns FXRateRepository implementation
 */
export function createFXRateRepository(
  database: Pick<typeof db, "query" | "select" | "selectDistinctOn">,
  fxRatesTable: typeof fxRates
): FXRateRepository {
  return {
    async getLatestRate(from: string, to: string): Promise<FXRate | null> {
      const result = await database.query.fxRates.findFirst({
        where: and(
          eq(fxRatesTable.fromCurrency, from.toUpperCase()),
          eq(fxRatesTable.toCurrency, to.toUpperCase())
        ),
        orderBy: [desc(fxRatesTable.date)],
      });

      if (!result) return null;

      return {
        fromCurrency: result.fromCurrency,
        toCurrency: result.toCurrency,
        rate: toSafeNumber(result.rate, 1),
        date: result.date,
        source: result.source,
      };
    },

    async getRateForDate(
      from: string,
      to: string,
      date: string
    ): Promise<FXRate | null> {
      const result = await database.query.fxRates.findFirst({
        where: and(
          eq(fxRatesTable.fromCurrency, from.toUpperCase()),
          eq(fxRatesTable.toCurrency, to.toUpperCase()),
          eq(fxRatesTable.date, date)
        ),
      });

      if (!result) return null;

      return {
        fromCurrency: result.fromCurrency,
        toCurrency: result.toCurrency,
        rate: toSafeNumber(result.rate, 1),
        date: result.date,
        source: result.source,
      };
    },

    async getMostRecentRateBefore(
      from: string,
      to: string,
      date: string
    ): Promise<FXRate | null> {
      const result = await database.query.fxRates.findFirst({
        where: and(
          eq(fxRatesTable.fromCurrency, from.toUpperCase()),
          eq(fxRatesTable.toCurrency, to.toUpperCase()),
          lte(fxRatesTable.date, date)
        ),
        orderBy: [desc(fxRatesTable.date)],
      });

      if (!result) return null;

      return {
        fromCurrency: result.fromCurrency,
        toCurrency: result.toCurrency,
        rate: toSafeNumber(result.rate, 1),
        date: result.date,
        source: result.source,
      };
    },

    async getLatestRates(
      fromCurrencies: string[],
      to: string,
      householdId: string,
      day?: RateDay
    ): Promise<Map<string, number>> {
      return readLatestFxRates(database, fxRatesTable, fromCurrencies, to, householdId, day);
    },
  };
}
