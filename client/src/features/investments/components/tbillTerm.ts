import { calendarDaysBetween } from "@shared/household-calendar";

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Days from purchase to maturity, or 0 while either date is missing or incomplete. */
export const tbillDaysHeld = (purchaseDate: string, maturityDate: string): number =>
  CALENDAR_DATE.test(purchaseDate) && CALENDAR_DATE.test(maturityDate) ? calendarDaysBetween(purchaseDate, maturityDate) : 0;

/**
 * NEW-35: a bill held for longer than its tenor is unusual but not proven
 * wrong, so its dates are kept and marked for the member to check.
 */
export const LONGER_THAN_TENOR = "Longer than the tenor. Check the dates against your purchase confirmation.";
