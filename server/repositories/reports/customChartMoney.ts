// Custom chart values and totals (Rule 1).
//
// The chart's values come from the report repositories already converted to
// the household currency. They are added and averaged in Decimal, as Money
// amounts (or, for the savings rate, as percentages). Exact money and numeric
// geometry are projected from those same amounts at the response edge.
import Decimal from "decimal.js";
import type { MoneyDto } from "@shared/money";
import type { ReportsCustomResponse } from "@shared/reports";
import { CalculationError } from "../../core/calculations/errors";
import { moneyFromDto, toMoneyDtoSafe } from "./moneyUtils";

export interface ChartRow {
  label: string;
  primary: Decimal;
  secondary?: Decimal;
  groupKey?: string;
}

export interface ChartPoint {
  label: string;
  primary: number;
  secondary?: number;
  groupKey?: string;
}

// A value in the household currency, as its Money amount.
export function chartAmount(value: MoneyDto | null | undefined, currency: string): Decimal {
  if (value?.currency && value.currency !== currency) {
    throw new CalculationError("MISSING_FX_RATE", { from: value.currency, to: currency, functionName: "executeCustomChart" });
  }
  return moneyFromDto(value, currency).amount;
}

// A percentage the chart plots (the savings rate): not money, but summed exactly too.
export function chartPercent(value: number | null | undefined): Decimal {
  return new Decimal(value ?? 0);
}

// The response's points: numbers only here, at the edge.
export function chartPoints(rows: readonly ChartRow[]): ChartPoint[] {
  return rows.map(({ label, primary, secondary, groupKey }) => ({
    label,
    primary: primary.toNumber(),
    ...(secondary !== undefined && { secondary: secondary.toNumber() }),
    ...(groupKey !== undefined && { groupKey }),
  }));
}

const sum = (values: readonly Decimal[]): Decimal => values.reduce((acc, value) => acc.plus(value), new Decimal(0));

// The chart's totals. A grouped chart passes the breakdown's own total, which
// also counts groups past the 25 it shows; the average is over the points
// shown, rounded half up to the cent.
export function projectChartAmounts(rows: readonly ChartRow[], { hasSecondary, total, currency }: {
  hasSecondary: boolean;
  total?: Decimal;
  currency?: string;
}): Pick<ReportsCustomResponse, "data" | "totals" | "money"> {
  const displayedTotal = sum(rows.map((row) => row.primary));
  const primary = total ?? displayedTotal;
  const secondary = hasSecondary ? sum(rows.map((row) => row.secondary ?? new Decimal(0))) : undefined;
  const average = rows.length > 0 ? displayedTotal.div(rows.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) : new Decimal(0);
  const legacy = {
    data: chartPoints(rows),
    totals: { primary: primary.toNumber(), secondary: secondary?.toNumber(), average: average.toNumber() },
  };
  if (currency === undefined) return legacy;

  const money = (amount: Decimal) => toMoneyDtoSafe(amount, currency);
  return {
    ...legacy,
    money: {
      points: rows.map(row => ({
        label: row.label,
        primary: money(row.primary),
        ...(row.secondary !== undefined && { secondary: money(row.secondary) }),
        ...(row.groupKey !== undefined && { groupKey: row.groupKey }),
      })),
      totals: { primary: money(primary), ...(secondary !== undefined && { secondary: money(secondary) }), average: money(average) },
    },
  };
}
