import { db } from "../db";
import { securities, securityPrices, fxRates, providerFxQuotes } from "@shared/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import YahooFinance from "yahoo-finance2";
import Decimal from "decimal.js";
import { readProviderFxObservation } from "./providerFxObservation";
import { logger } from "../utils/logger";
import { businessAuditService } from "./BusinessAuditService";
import { withTransaction } from "../utils/withTransaction";
import { assertJobRunCurrent, isRunFenced } from "../core/scheduling/jobRunFence";

const yahooFinance = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

/**
 * The operator who triggered a manual refresh. Reference prices and rates are
 * global, so their audit rows never name a household (NEW-13): a household's
 * audit view, export and erasure must not carry them. A scheduled run has no
 * actor and is audited with a null user too.
 */
export interface MarketRefreshActor {
  userId: string;
}

export class MarketDataService {
  /**
   * Update all active security prices that have symbols. Each security's price
   * update, history row and audit row commit together (Rule 9).
   */
  async updateSecurityPrices(actor?: MarketRefreshActor): Promise<{ updated: number; failed: number }> {
    const activeSecurities = await db.query.securities.findMany({
      // NEW-13: a household's custom security is priced by that household only.
      where: sql`${securities.symbol} IS NOT NULL AND ${securities.ownerHouseholdId} IS NULL`,
    });

    let updated = 0;
    let failed = 0;

    for (const sec of activeSecurities) {
      try {
        if (!sec.symbol) continue;

        // Fetch quote
        const quote = await yahooFinance.quote(sec.symbol);
        const price = quote.regularMarketPrice;

        if (price !== undefined) {
          await withTransaction(async (tx) => {
            // Update security record
            await tx
              .update(securities)
              .set({
                currentPrice: price.toString(),
                lastPriceUpdate: new Date(),
              })
              .where(eq(securities.id, sec.id));

            // Log to historical prices
            await tx.insert(securityPrices).values({
              securityId: sec.id,
              price: price.toString(),
              date: new Date().toISOString().split("T")[0],
              source: "yahoo_finance",
            });

            await businessAuditService.logUpdate({
              tx,
              userId: actor?.userId ?? null,
              householdId: null,
              entityType: "security_price",
              entityId: sec.id,
              oldValue: { currentPrice: sec.currentPrice },
              newValue: { currentPrice: price.toString() },
              metadata: { symbol: sec.symbol, source: "yahoo_finance" },
            });
          });

          updated++;
        }
      } catch (err) {
        logger.error(
          "Failed to update security price",
          { symbol: sec.symbol },
          err as Error
        );
        failed++;
      }
    }

    return { updated, failed };
  }

  /**
   * Update USD/ZMW FX rate using multiple sources for reliability
   */
  async updateFXRates(actor?: MarketRefreshActor): Promise<{ success: boolean; rate: number | null }> {
    try {
      let quote: ReturnType<typeof readProviderFxObservation>;
      try {
        const payload = await yahooFinance.quote("USDZMW=X");
        quote = readProviderFxObservation("yahoo_finance", payload, new Date());
        if (quote.validThrough < new Date().toISOString().slice(0, 10)) throw new Error("Expired Yahoo FX quote");
      } catch {
        logger.warn("Yahoo Finance FX quote unavailable, trying fallback");
        const response = await fetch("https://api.exchangerate-api.com/v4/latest/USD");
        if (!response.ok) throw new Error("Fallback FX request failed");
        quote = readProviderFxObservation("exchangerate_api", await response.json(), new Date());
        if (quote.validThrough < new Date().toISOString().slice(0, 10)) throw new Error("Expired fallback FX quote");
      }

      const rate = await db.transaction(async tx => {
        // Serialize both the observation and the compatibility write for this pair.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('provider-fx:USD:ZMW', 0))`);
        // OPS-013: a scheduled run replaced while it waited for its quote writes nothing.
        await assertJobRunCurrent(tx);
        const [inserted] = await tx.insert(providerFxQuotes).values(quote).onConflictDoNothing().returning();
        if (!inserted) {
          const prior = await tx.query.providerFxQuotes.findFirst({ where: and(
            eq(providerFxQuotes.fromCurrency, quote.fromCurrency), eq(providerFxQuotes.toCurrency, quote.toCurrency),
            eq(providerFxQuotes.provider, quote.provider), eq(providerFxQuotes.quotedAt, quote.quotedAt),
          ) });
          if (!prior || !new Decimal(prior.rate).equals(quote.rate)) throw new Error("Conflicting provider FX observation");
        }
        const current = await tx.query.providerFxQuotes.findFirst({ where: and(
          eq(providerFxQuotes.fromCurrency, quote.fromCurrency), eq(providerFxQuotes.toCurrency, quote.toCurrency),
          eq(providerFxQuotes.effectiveDate, quote.effectiveDate),
        ), orderBy: [desc(providerFxQuotes.quotedAt), providerFxQuotes.provider] });
        if (!current) throw new Error("Missing provider FX observation");
        const matching = and(
          eq(fxRates.fromCurrency, quote.fromCurrency),
          eq(fxRates.toCurrency, quote.toCurrency),
          eq(fxRates.date, quote.effectiveDate),
        );
        const mirrorFields = { id: fxRates.id, rate: fxRates.rate, source: fxRates.source };
        // Provenance is the observation ID for this pair and date. The mirror's
        // provider label may follow a newer selected observation.
        const [owned] = await tx.select(mirrorFields).from(fxRates)
          .innerJoin(providerFxQuotes, and(
            eq(providerFxQuotes.id, fxRates.id),
            eq(providerFxQuotes.fromCurrency, fxRates.fromCurrency),
            eq(providerFxQuotes.toCurrency, fxRates.toCurrency),
            eq(providerFxQuotes.effectiveDate, fxRates.date),
          ))
          .where(and(matching, inArray(fxRates.source, ["yahoo_finance", "exchangerate_api"])))
          .limit(1).for("update", { of: fxRates });
        const values = {
          rate: new Decimal(current.rate).toFixed(4, Decimal.ROUND_HALF_UP),
          source: current.provider,
        };
        let after: typeof owned | undefined;
        if (owned) {
          if (!new Decimal(owned.rate).equals(values.rate) || owned.source !== values.source) {
            [after] = await tx.update(fxRates).set(values).where(eq(fxRates.id, owned.id)).returning(mirrorFields);
          }
        } else if (!await tx.query.fxRates.findFirst({ columns: { id: true }, where: matching })) {
          [after] = await tx.insert(fxRates).values({ ...values, id: current.id, fromCurrency: quote.fromCurrency,
            toCurrency: quote.toCurrency, date: quote.effectiveDate })
            .onConflictDoNothing({ target: fxRates.id }).returning(mirrorFields);
        }

        const compatibilityMirror = after && {
          id: after.id,
          providerQuoteId: current.id,
          before: owned ? { rate: owned.rate, source: owned.source } : null,
          after: { rate: after.rate, source: after.source },
        };
        const pair = `${quote.fromCurrency}/${quote.toCurrency}`;
        // A newly inserted quote can arrive late. Only its own mirror change
        // belongs in the observation event.
        const sameObservation = inserted?.id === current.id;
        if (inserted) {
          await businessAuditService.log({
            tx,
            userId: actor?.userId ?? null,
            householdId: null,
            action: "UPDATE",
            entityType: "fx_rate",
            entityId: inserted.id,
            details: {
              pair,
              provider: inserted.provider,
              rate: inserted.rate,
              effectiveDate: inserted.effectiveDate,
              ...(sameObservation && compatibilityMirror ? { compatibilityMirror } : {}),
            },
          });
        }
        if (compatibilityMirror && !sameObservation) {
          await businessAuditService.log({
            tx,
            userId: actor?.userId ?? null,
            householdId: null,
            action: "UPDATE",
            entityType: "fx_rate",
            entityId: compatibilityMirror.id,
            details: {
              event: "fx_compatibility_mirror_repaired",
              pair,
              effectiveDate: current.effectiveDate,
              compatibilityMirror,
            },
          });
        }
        return Number(current.rate);
      });
      return { success: true, rate };
    } catch (err) {
      if (isRunFenced(err)) throw err;
      logger.error("Critical failure updating FX rates", {}, err as Error);
    }
    return { success: false, rate: null };
  }
}

export const marketDataService = new MarketDataService();
