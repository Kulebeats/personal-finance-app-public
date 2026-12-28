import type { AnnualComparedFigure, AnnualNetWorth, ReportsAnnualResponse } from "@shared/reports";
import { toMoneyNumber } from "./money";

/** The change against last year, or undefined when last year has nothing to compare with. */
export function annualChangePct(
  comparison: ReportsAnnualResponse["comparison"],
  figure: AnnualComparedFigure,
): number | undefined {
  if (!comparison || comparison.noBasis?.includes(figure)) return undefined;
  return comparison[`${figure}ChangePct` as const];
}

const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(date).toLocaleDateString("en-GB", { ...options, timeZone: "UTC" });

const FULL_DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

/** The year's net worth and the line under it; a null value was never known for that year. */
export function annualNetWorthCard(
  { year, totals, netWorthInYear }: Pick<ReportsAnnualResponse, "year" | "totals" | "netWorthInYear">,
  formatCurrency: (amount: number) => string,
): { value: number | null; subtitle: string } {
  // An older server sends only the totals, without the days they belong to.
  if (!netWorthInYear) return { value: toMoneyNumber(totals.netWorth), subtitle: "Latest value" };
  const shown: AnnualNetWorth = netWorthInYear;
  if (shown.value === null) {
    return { value: null, subtitle: shown.status === "incomplete"
      ? "Some assets couldn't be valued" : `No net worth history available for ${year}` };
  }
  const value = toMoneyNumber(shown.value);
  if (shown.status === "live") return { value, subtitle: "Today's value. No history available yet" };
  if (!shown.change) return { value, subtitle: `As of ${formatDay(shown.asOf, FULL_DAY)}` };
  const change = toMoneyNumber(shown.change.amount);
  return { value, subtitle: `${change >= 0 ? "+" : ""}${formatCurrency(change)} since ${formatDay(shown.change.from, FULL_DAY)}` };
}

/** The period the changes compare with, or undefined when nothing is compared or an older server did not say. */
export function comparedPeriodLabel(comparison: ReportsAnnualResponse["comparison"]): string | undefined {
  if (!comparison?.previousRange) return undefined;
  const { from, to } = comparison.previousRange;
  if (to.endsWith("-12-31")) return `Changes compare with all of ${to.slice(0, 4)}`;
  const last = formatDay(to, FULL_DAY);
  return from === to ? `Changes compare with ${last}`
    : `Changes compare with ${formatDay(from, { day: "numeric", month: "short" })} to ${last}`;
}
