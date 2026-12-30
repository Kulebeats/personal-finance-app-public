/**
 * Transfer FX Service
 *
 * Cross-currency FX validation and calculation logic for transfers.
 * Split from TransferService to maintain LOC limits.
 *
 * @module services/TransferFxService
 */

import { ValidationError } from "../utils/errorHandler";
import { Money } from "../core/money";
import { exactProduct } from "../core/money/exact-sum";
import { logger } from "../utils/logger";
import Decimal from "decimal.js";

export interface FxData {
  fxRate: string;
  fxBaseCurrency: string;
  fxQuoteCurrency: string;
  fxTimestamp: Date;
  fxSource: string;
  convertedAmount: string;
  convertedAmountCurrency: string;
}

export interface FxCalculationParams {
  amount: Money;
  fromCurrency: string;
  toCurrency: string;
  baseCurrency: string;
  householdId: string;
  /** The day the transfer is booked on, YYYY-MM-DD: the household amount uses that day's rate. */
  date: string;
  fxRate?: string | null;
  fxSource?: string;
}

/**
 * An amount taken through one or more rates and rounded once, to the cent. Decimal's
 * global 20 digits are too few: 4999999999.99 at 1.000000000001 would book 5000000000.00.
 */
export function convertTransferAmount(amount: Money, toCurrency: string, ...rates: string[]): string {
  return rates.reduce((value, rate) => exactProduct(value, rate, toCurrency), amount).toString();
}

/**
 * Validate and calculate FX data for cross-currency transfers
 */
export async function calculateFxData(
  params: FxCalculationParams
): Promise<FxData> {
  const { amount, fromCurrency, toCurrency, baseCurrency, householdId, date, fxRate, fxSource } = params;

  if (!fxRate) {
    throw new ValidationError(
      "FX rate is required for cross-currency transfers",
      [
        { field: "fxRate", message: `Transfer between ${fromCurrency} and ${toCurrency} requires an FX rate` },
      ]
    );
  }

  // Use Decimal for precise FX arithmetic (CLAUDE.md Money/Arithmetic Rule)
  let fxRateDecimal: Decimal;
  try {
    fxRateDecimal = new Decimal(fxRate);
  } catch {
    throw new ValidationError("FX rate must be a valid number", [
      { field: "fxRate", message: "Invalid FX rate value" },
    ]);
  }

  if (fxRateDecimal.isNaN() || fxRateDecimal.lte(0)) {
    throw new ValidationError("FX rate must be a positive number", [
      { field: "fxRate", message: "Invalid FX rate value" },
    ]);
  }

  // Calculate converted amount in target currency
  const convertedToTarget = convertTransferAmount(amount, toCurrency, fxRate);

  // Determine which currency to store the converted amount in
  let convertedAmountBase: string;
  let convertedAmountCurrency: string;

  if (toCurrency === baseCurrency) {
    // Target account is in base currency
    convertedAmountBase = convertedToTarget;
    convertedAmountCurrency = baseCurrency;
  } else if (fromCurrency === baseCurrency) {
    // Source is base currency, store the original amount
    convertedAmountBase = amount.toString();
    convertedAmountCurrency = baseCurrency;
  } else {
    // Neither side is base currency - try to convert to base for consistent reporting
    convertedAmountBase = convertedToTarget;
    convertedAmountCurrency = toCurrency;

    try {
      const { readDatedFlowRates } = await import("../repositories/fx/datedFlowRates");
      const fxRatesToBase = await readDatedFlowRates([fromCurrency, toCurrency], baseCurrency, householdId, date);

      const fromToBaseRate = fxRatesToBase.get(fromCurrency);
      const toToBaseRate = fxRatesToBase.get(toCurrency);

      if (fromToBaseRate) {
        convertedAmountBase = convertTransferAmount(amount, baseCurrency, fromToBaseRate);
        convertedAmountCurrency = baseCurrency;
      } else if (toToBaseRate) {
        // Derive from->base using provided from->to fxRate and to->base rate
        convertedAmountBase = convertTransferAmount(amount, baseCurrency, fxRate, toToBaseRate);
        convertedAmountCurrency = baseCurrency;

        logger.warn("Derived base FX rate for cross-currency transfer", {
          householdId,
          fromCurrency,
          toCurrency,
          baseCurrency,
          providedFxRate: fxRate,
          toToBaseRate,
        });
      } else {
        logger.warn("Missing FX rates for base currency conversion", {
          householdId,
          fromCurrency,
          toCurrency,
          baseCurrency,
          providedFxRate: fxRate,
        });
      }
    } catch (err) {
      logger.warn("FX lookup failed for base currency conversion", {
        householdId,
        fromCurrency,
        toCurrency,
        baseCurrency,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logger.info("Cross-currency transfer FX calculated", {
    householdId,
    fromCurrency,
    toCurrency,
    baseCurrency,
    fxRate,
    originalAmount: amount.toString(),
    convertedAmount: convertedAmountBase,
    convertedAmountCurrency,
  });

  return {
    fxRate,
    fxBaseCurrency: fromCurrency,
    fxQuoteCurrency: toCurrency,
    fxTimestamp: new Date(),
    fxSource: fxSource || "manual",
    convertedAmount: convertedAmountBase,
    convertedAmountCurrency,
  };
}

/** `convertedAmount` is the household-currency amount; without a rate to that currency there is none to store. */
export function householdConvertedAmount(fxData: FxData, baseCurrency: string): string | null {
  return fxData.convertedAmountCurrency === baseCurrency ? fxData.convertedAmount : null;
}
