import Decimal from "decimal.js";
import type { AnnualComparedFigure, ReportsAnnualResponse, ReportsNetWorthResponse } from "@shared/reports";
import { Money } from "../../core/money";
import { moneyFromDto } from "./moneyUtils";

/** One year's compared amounts; null when nothing was recorded to compare. */
export type AnnualFigures = Readonly<Record<AnnualComparedFigure, Money | null>>;

/** The change as a share of last year's size, so a smaller debt reads as a rise. Null without a basis. */
function changePct(current: Money | null, previous: Money | null): number | null {
  if (!current || !previous || previous.amount.isZero()) return null;
  return current.subtract(previous).amount.div(previous.amount.abs()).times(100)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

/** The year's last recorded net worth. A year without a capture reports today's value, which is not that year's. */
export function recordedYearEndNetWorth(report: ReportsNetWorthResponse, currency: string): Money | null {
  if (report.historyCoverage === "current_only") return null;
  const last = report.series[0]?.data.at(-1);
  return last ? moneyFromDto(last.y, currency) : null;
}

export function compareAnnualFigures(current: AnnualFigures, previous: AnnualFigures): NonNullable<ReportsAnnualResponse["comparison"]> {
  const pct = (figure: AnnualComparedFigure) => changePct(current[figure], previous[figure]);
  const figures = ["income", "expenses", "savingsContributions", "netSavings", "debtPaid", "netWorth"] as const;
  return {
    incomeChangePct: pct("income") ?? 0,
    expensesChangePct: pct("expenses") ?? 0,
    savingsContributionsChangePct: pct("savingsContributions") ?? 0,
    netSavingsChangePct: pct("netSavings") ?? 0,
    debtPaidChangePct: pct("debtPaid") ?? 0,
    netWorthChangePct: pct("netWorth") ?? 0,
    noBasis: figures.filter((figure) => pct(figure) === null),
  };
}
