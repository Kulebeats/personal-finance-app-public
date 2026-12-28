import type { AnnualComparedFigure, ReportsAnnualResponse } from "@shared/reports";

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

/** The period the changes compare with, or undefined when nothing is compared or an older server did not say. */
export function comparedPeriodLabel(comparison: ReportsAnnualResponse["comparison"]): string | undefined {
  if (!comparison?.previousRange) return undefined;
  const { from, to } = comparison.previousRange;
  if (to.endsWith("-12-31")) return `Changes compare with all of ${to.slice(0, 4)}`;
  const last = formatDay(to, { day: "numeric", month: "short", year: "numeric" });
  return from === to ? `Changes compare with ${last}`
    : `Changes compare with ${formatDay(from, { day: "numeric", month: "short" })} to ${last}`;
}
