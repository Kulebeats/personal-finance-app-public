import type { ReportsCompareMode, ReportsInterval } from "@shared/reports";
import { calendarDaysBetween, shiftCalendarDate } from "@shared/household-calendar";
import { sameDayInYear } from "./annualComparison";
import { bucketStart } from "./cashflowBuckets";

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
 * The bucket of the current range that a compared day belongs to: the bucket of the day it is compared with.
 * The buckets then add up to the compared total even where the two ranges touch a different number of weeks
 * or months. No compared day falls on a 29 February the earlier year did not have.
 */
export function comparedBucket(
  day: string, current: DateRange, previous: DateRange, mode: ComparedMode, interval: ReportsInterval,
): string {
  const comparedWith = mode === "previous_year" ? sameDayYearsAway(day, 1)
    : shiftCalendarDate(current.from, calendarDaysBetween(previous.from, day));
  // 28 February stands in for a range that starts on 29 February.
  return bucketStart(comparedWith < current.from ? current.from : comparedWith, interval);
}
