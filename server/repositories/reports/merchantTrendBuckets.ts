import type { ReportsCompareMode, ReportsSpendingTrendResponse } from "@shared/reports";
import { Money, toMoneyDto } from "../../core/money";
import { exactAdd, exactSubtract, exactSum } from "../../core/money/exact-sum";
import { bucketKeys, bucketStart } from "./cashflowBuckets";
import { percentOf } from "./moneyUtils";
import { comparedBucket } from "./trendComparison";

export type MerchantSpendingDay = { day: string; amount: string };
export type MerchantTrendComparison = {
  mode: Exclude<ReportsCompareMode, "none">;
  range: { from: string; to: string };
};

/** Map booked days to displayed periods before rounding either window. */
export function bucketMerchantTrend(
  rows: MerchantSpendingDay[], range: ReportsSpendingTrendResponse["range"], comparison?: MerchantTrendComparison,
): ReportsSpendingTrendResponse {
  const { from, to, interval, baseCurrency: currency } = range;
  const zero = Money.zero(currency);
  const current = new Map<string, Money>();
  const previous = new Map<string, Money>();
  const mapPrevious = comparison && ((day: string) => comparedBucket(day, range, comparison.range, comparison.mode, interval));
  const previousKeys = comparison && mapPrevious
    ? new Set(bucketKeys(comparison.range.from, comparison.range.to, "day").map(mapPrevious))
    : undefined;

  for (const { day, amount } of rows) {
    const value = new Money(amount, currency);
    if (day >= from && day <= to) {
      const key = bucketStart(day, interval);
      current.set(key, exactAdd(current.get(key) ?? zero, value));
    }
    if (comparison && mapPrevious && day >= comparison.range.from && day <= comparison.range.to) {
      const key = mapPrevious(day);
      previous.set(key, exactAdd(previous.get(key) ?? zero, value));
    }
  }

  const cents = (value: Money) => new Money(value.toString(), currency);
  const periods = bucketKeys(from, to, interval).map(date => ({
    date,
    current: cents(current.get(date) ?? zero),
    previous: previousKeys?.has(date) ? cents(previous.get(date) ?? zero) : undefined,
  }));
  const currentTotal = exactSum(periods.map(period => period.current), currency);
  const previousTotal = comparison ? exactSum(periods.map(period => period.previous ?? zero), currency) : undefined;

  return {
    range,
    compare: comparison?.mode ?? "none",
    totals: {
      current: toMoneyDto(currentTotal, currency),
      previous: previousTotal && toMoneyDto(previousTotal, currency),
      changePct: previousTotal && !previousTotal.isZero()
        ? percentOf(exactSubtract(currentTotal, previousTotal), previousTotal, 2)
        : undefined,
    },
    series: periods.map(period => ({
      date: period.date,
      current: toMoneyDto(period.current, currency),
      previous: period.previous && toMoneyDto(period.previous, currency),
    })),
  };
}
