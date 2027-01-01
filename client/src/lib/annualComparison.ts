import type { MoneyDto } from "@shared/money";
import type { AnnualComparedFigure, ReportsAnnualResponse } from "@shared/reports";

export type AnnualReportMoney = MoneyDto & { amount: `${number}` };

/** The change against last year, or undefined when last year has nothing to compare with. */
export function annualChangePct(
  comparison: ReportsAnnualResponse["comparison"],
  figure: AnnualComparedFigure,
): number | undefined {
  if (!comparison) return undefined;
  const { noBasis } = comparison;
  if (noBasis !== undefined && (!Array.isArray(noBasis) || noBasis.includes(figure))) return undefined;
  const change = comparison[`${figure}ChangePct` as const];
  return Number.isFinite(change) ? change : undefined;
}

const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(date).toLocaleDateString("en-GB", { ...options, timeZone: "UTC" });

const FULL_DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

/** The year's net worth and the line under it; a null value was never known for that year. */
export function annualNetWorthCard(
  { year, totals, netWorthInYear }: Pick<ReportsAnnualResponse, "year" | "totals" | "netWorthInYear">,
  readMoney: (value: unknown) => AnnualReportMoney | null,
  formatCurrency: (amount: `${number}`, currency: string) => string,
): { value: AnnualReportMoney | null; subtitle: string } {
  const unavailable = { value: null, subtitle: "Net worth unavailable" };
  // An older server sends only the totals, without the days they belong to.
  if (netWorthInYear === undefined) {
    const value = readMoney(totals.netWorth);
    return value ? { value, subtitle: "Latest value" } : unavailable;
  }
  if (netWorthInYear?.status === "incomplete") return { value: null, subtitle: "Some assets couldn't be valued" };
  if (netWorthInYear?.status === "not_recorded") {
    return { value: null, subtitle: `No net worth history available for ${year}` };
  }
  if (netWorthInYear?.status !== "recorded" && netWorthInYear?.status !== "live") return unavailable;

  const isReportDay = (date: unknown): date is string => typeof date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(date) && date.startsWith(`${year}-`) && new Date(date).toJSON()?.slice(0, 10) === date;
  const value = readMoney(netWorthInYear.value);
  if (!value || !isReportDay(netWorthInYear.asOf)) return unavailable;
  if (netWorthInYear.status === "live") return { value, subtitle: "Today's value. No history available yet" };

  const from = netWorthInYear.change?.from;
  const change = readMoney(netWorthInYear.change?.amount);
  if (!change || !isReportDay(from) || from >= netWorthInYear.asOf) {
    return { value, subtitle: `As of ${formatDay(netWorthInYear.asOf, FULL_DAY)}` };
  }
  const sign = change.amount.startsWith("-") ? "" : "+";
  return { value, subtitle: `${sign}${formatCurrency(change.amount, change.currency)} since ${formatDay(from, FULL_DAY)}` };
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
