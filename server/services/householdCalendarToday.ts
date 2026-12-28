import { eq } from "drizzle-orm";
import { households } from "@shared/schema";
import { householdCalendarDate, LEGACY_HOUSEHOLD_CALENDAR_ZONE, normalizeHouseholdTimeZone } from "@shared/household-calendar";
import { HttpError } from "../core/errors";
import type { db } from "../db";

export class HouseholdCalendarUnavailable extends HttpError {
  readonly statusCode = 422;
  readonly code = "HOUSEHOLD_CALENDAR_UNAVAILABLE";
  constructor() { super("The household time zone is not a supported named zone. An owner can set it again."); }
}

/** The one instant source for household calendar dates; tests pin it, never the global Date. */
export const calendarClock = { now: (): Date => new Date() };

type CalendarReader = Pick<typeof db, "select">;

/** The household's calendar zone: its owner-chosen zone, else UTC for a legacy household. */
export async function householdCalendarZone(reader: CalendarReader, householdId: string): Promise<string> {
  const [row] = await reader.select({ timeZone: households.timeZone }).from(households).where(eq(households.id, householdId));
  return storedHouseholdCalendarZone(row?.timeZone);
}

export function storedHouseholdCalendarZone(timeZone: string | null | undefined): string {
  if (!timeZone) return LEGACY_HOUSEHOLD_CALENDAR_ZONE;
  try {
    return normalizeHouseholdTimeZone(timeZone);
  } catch {
    throw new HouseholdCalendarUnavailable();
  }
}

/** Today's date (YYYY-MM-DD) on the household's own calendar, never the host's or UTC's. */
export async function householdToday(reader: CalendarReader, householdId: string): Promise<string> {
  return householdCalendarDate(calendarClock.now(), await householdCalendarZone(reader, householdId));
}

/** The calendar date (YYYY-MM-DD) that `instant` falls on for a household with this stored zone. */
export function householdDateAt(instant: Date, storedZone: string | null | undefined): string {
  return householdCalendarDate(instant, storedHouseholdCalendarZone(storedZone));
}

/** The dates that choose rates: the household's own rows by its calendar, provider rows by UTC. */
export interface RateDay { ownDate: string; utcDate: string }

/**
 * One instant on the two calendars a current valuation needs (NEW-15). Every price
 * and rate of one valuation must use the same one: a second reading of the clock
 * can fall on the next day.
 */
export interface ValuationDay extends RateDay { asOf: Date }

export function valuationDayAt(asOf: Date, storedZone: string | null | undefined): ValuationDay {
  return { asOf, ownDate: householdDateAt(asOf, storedZone), utcDate: asOf.toISOString().slice(0, 10) };
}

export async function readValuationDay(
  reader: CalendarReader, householdId: string, asOf: Date = calendarClock.now(),
): Promise<ValuationDay> {
  return valuationDayAt(asOf, await householdCalendarZone(reader, householdId));
}

/** The last zone on Earth to begin a day is twelve hours behind UTC. */
const LAST_ZONE_LAG_MS = 12 * 60 * 60 * 1000;

/**
 * The last day of a range that counts as actuals: a posting counts only once its date arrives on the
 * household's calendar (owner, 9 Dec 2026). A last day that has begun in every zone needs no calendar.
 */
export async function actualsThrough(reader: CalendarReader, householdId: string, to: string): Promise<string> {
  const begunEverywhere = new Date(calendarClock.now().getTime() - LAST_ZONE_LAG_MS).toISOString().slice(0, 10);
  if (to <= begunEverywhere) return to;
  const today = await householdToday(reader, householdId);
  return to < today ? to : today;
}
