import type { ReportsCompareMode, ReportsInterval } from "@shared/reports";
import type { MoneyDto } from "@shared/money";
import { calendarDaysBetween, shiftCalendarDate } from "@shared/household-calendar";
import { Money } from "../../core/money";
import { sameDayInYear } from "./annualComparison";
import { bucketStart } from "./cashflowBuckets";
import { moneyFromDto } from "./moneyUtils";

type DateRange = { from: string; to: string };
type ComparedMode = Exclude<ReportsCompareMode, "none">;

const sameDayYearsAway = (day: string, years: number): string =>
  sameDayInYear(Number.parseInt(day.slice(0, 4), 10) + years, day);

/** The dates a range is compared with: as many days straight before it, or the same dates a year earlier. */
export function comparedRange({ from, to }: DateRange, mode: ComparedMode): DateRange {
  if (mode === "previous_year") return { from: sameDayYearsAway(from, -1), to: sameDayYearsAway(to, -1) };
  const previousTo = shiftCalendarDate(from, -1);
  return { from: shiftCalendarDate(previousTo, -calendarDaysBetween(from, to)), to: previousTo };
}

/**
 * The compared days' amounts under the buckets of the current range. Each day joins the bucket of the day it
 * is compared with, so the buckets add up to the compared total even where the two ranges touch a different
 * number of weeks or months. A bucket with no compared day (a 29 February) is absent.
 */
export function comparedByBucket(
  days: ReadonlyArray<{ periodStart: string; expenses: MoneyDto }>,
  current: DateRange, previous: DateRange, mode: ComparedMode, interval: ReportsInterval, currency: string,
): Map<string, Money> {
  return days.reduce((buckets, { periodStart, expenses }) => {
    const comparedWith = mode === "previous_year" ? sameDayYearsAway(periodStart, 1)
      : shiftCalendarDate(current.from, calendarDaysBetween(previous.from, periodStart));
    // 28 February stands in for a range that starts on 29 February.
    const bucket = bucketStart(comparedWith < current.from ? current.from : comparedWith, interval);
    return buckets.set(bucket, (buckets.get(bucket) ?? Money.zero(currency)).add(moneyFromDto(expenses, currency)));
  }, new Map<string, Money>());
}
