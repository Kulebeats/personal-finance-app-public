import { formatDisplayDate } from "@/lib/dates";

export interface RateEntry {
  fromCurrency: string;
  toCurrency: string;
  rate: string;
  date: string;
  validThrough: string;
}

export interface HouseholdRate extends RateEntry {
  id: string;
}

// The server's limits: below 100,000,000,000, with at most eight decimal places.
const RATE_FORMAT = /^\d{1,11}(?:\.\d{1,8})?$/;

/** What stops this rate from being saved, in words for the member; null when nothing does. */
export function checkRateEntry(entry: RateEntry, saved: readonly HouseholdRate[]): string | null {
  if (!RATE_FORMAT.test(entry.rate) || !/[1-9]/.test(entry.rate)) {
    return "Enter a rate above zero, such as 27.50, with at most 8 decimal places.";
  }
  if (!entry.date || !entry.validThrough) return "Enter the first and last day the rate covers.";
  if (entry.validThrough < entry.date) return "The last day can't be before the first day.";
  const overlap = saved.find((rate) => rate.fromCurrency === entry.fromCurrency && rate.toCurrency === entry.toCurrency
    && rate.date <= entry.validThrough && rate.validThrough >= entry.date);
  return overlap
    ? `You already have a ${entry.fromCurrency} rate from ${formatDisplayDate(overlap.date)} to ${formatDisplayDate(overlap.validThrough)}. Choose days outside it.`
    : null;
}
