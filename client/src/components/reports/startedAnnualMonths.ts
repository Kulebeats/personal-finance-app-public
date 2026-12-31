import { parsePeriodStart } from "./annualPeriods";

export function readElapsedMonths(report: unknown): unknown {
  return report !== null && typeof report === "object" && "elapsedMonths" in report ? report.elapsedMonths : undefined;
}

function monthInYear(row: unknown, year: number): number | undefined {
  if (!row || typeof row !== "object" || !("periodStart" in row) || typeof row.periodStart !== "string") return undefined;
  try {
    const period = parsePeriodStart(row.periodStart);
    return period.year === year ? period.month : undefined;
  } catch {
    return undefined;
  }
}

/** Preserve legacy order. With a cutoff, only dated started rows are usable and missing slots stay gaps. */
export function startedAnnualMonths<Row>(rows: readonly Row[], year: number, elapsedMonths: unknown): {
  rows: readonly (Row | null)[];
  complete: boolean;
} {
  if (elapsedMonths === undefined) return { rows, complete: true };
  if (typeof elapsedMonths !== "number" || !Number.isInteger(elapsedMonths) || elapsedMonths < 1 || elapsedMonths > 12) {
    return { rows: [], complete: false };
  }

  const started = Array<Row | null>(elapsedMonths).fill(null);
  const seen = new Set<number>();
  let invalid = false;
  for (const row of rows) {
    const month = monthInYear(row, year);
    if (month === undefined) {
      invalid = true;
    } else if (month <= elapsedMonths) {
      if (seen.has(month)) {
        started[month - 1] = null;
        invalid = true;
      } else {
        started[month - 1] = row;
        seen.add(month);
      }
    }
  }
  return { rows: started, complete: !invalid && seen.size === elapsedMonths };
}
