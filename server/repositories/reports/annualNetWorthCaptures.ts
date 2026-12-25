import { isCurrencyCode } from "@shared/denomination";
import { shiftCalendarDate } from "@shared/household-calendar";
import type { MoneyDto } from "@shared/money";
import type { ReportsNetWorthResponse } from "@shared/reports";
import { Money } from "../../core/money";
import { monthOf } from "./netWorthGaps";

type NetWorthPoint = ReportsNetWorthResponse["series"][number]["data"][number];
export type CapturesByMonth = ReadonlyMap<string, NetWorthPoint>;

/** The latest recorded value in each month of the range, as the net-worth history reader takes it. */
export function latestCapturesByMonth(
  report: ReportsNetWorthResponse,
  from: string,
  to: string,
): CapturesByMonth {
  const captures = new Map<string, NetWorthPoint>();
  if (report.historyCoverage === "current_only") return captures;
  for (const point of report.series[0]?.data ?? []) {
    if (point.x < from || point.x > to) continue;
    const monthStart = `${monthOf(point.x)}-01`;
    const previous = captures.get(monthStart);
    if (!previous || point.x > previous.x) captures.set(monthStart, point);
  }
  return captures;
}

/**
 * The change from the month before to the month starting `monthStart`, or null
 * unless both have a capture in the report's currency: a gap is never a zero.
 */
export function capturedMonthlyChange(
  report: ReportsNetWorthResponse,
  captures: CapturesByMonth,
  monthStart: string,
  currency: string,
): Money | null {
  if (report.historyCoverage !== "snapshots" || !isCurrencyCode(currency)) return null;
  const previousMonth = `${monthOf(shiftCalendarDate(monthStart, -1))}-01`;
  const previous: MoneyDto | undefined = captures.get(previousMonth)?.y;
  const current: MoneyDto | undefined = captures.get(monthStart)?.y;
  if (previous?.currency !== currency || current?.currency !== currency) return null;
  return new Money(current.amount, currency).subtract(new Money(previous.amount, currency));
}
