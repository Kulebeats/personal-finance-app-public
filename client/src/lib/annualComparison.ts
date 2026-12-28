import type { AnnualComparedFigure, ReportsAnnualResponse } from "@shared/reports";

/** The change against last year, or undefined when last year has nothing to compare with. */
export function annualChangePct(
  comparison: ReportsAnnualResponse["comparison"],
  figure: AnnualComparedFigure,
): number | undefined {
  if (!comparison || comparison.noBasis?.includes(figure)) return undefined;
  return comparison[`${figure}ChangePct` as const];
}
