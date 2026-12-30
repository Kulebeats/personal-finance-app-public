import { householdCalendarDate, LEGACY_HOUSEHOLD_CALENDAR_ZONE, shiftCalendarDate } from "@shared/household-calendar";
import { calendarClock, HouseholdCalendarUnavailable, householdCalendarZone } from "../householdCalendarToday";

const trailingMonths = new Map([["1m", 1], ["3m", 3], ["6m", 6], ["1y", 12]]);

/** Balance history has historically used UTC when no usable household zone is set. */
export async function accountBalanceHistoryToday(
  reader: Parameters<typeof householdCalendarZone>[0],
  householdId: string,
): Promise<string> {
  const instant = calendarClock.now();
  let zone: string;
  try {
    zone = await householdCalendarZone(reader, householdId);
  } catch (error) {
    if (!(error instanceof HouseholdCalendarUnavailable)) throw error;
    zone = LEGACY_HOUSEHOLD_CALENDAR_ZONE;
  }
  return householdCalendarDate(instant, zone);
}

export function accountBalanceHistoryStartDate(range: string, today: string): string {
  if (range === "all") return "0001-01-01";
  if (range === "1w") return shiftCalendarDate(today, -7);
  if (range === "ytd") return today.slice(0, 4) + "-01-01";
  const months = trailingMonths.get(range);
  if (months === undefined) return "2000-01-01";

  // Keep the existing rolling range offsets, including month overflow, on civil dates.
  const start = new Date(today + "T00:00:00Z");
  start.setUTCMonth(start.getUTCMonth() - months);
  return start.toISOString().slice(0, 10);
}
