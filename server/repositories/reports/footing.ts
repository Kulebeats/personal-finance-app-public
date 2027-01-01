/**
 * Footing a report's parts to its total (NEW-34, RC-11; R12 residual policy).
 *
 * Aggregates stay at full precision. At output the total is that precise sum
 * rounded once, half up, to the cent: the same total cash flow shows for the
 * same rows, and the same in every grouping or mode of a screen. Each part is
 * rounded down to the cent, and the cents left over (total minus those floors)
 * go one at a time to the parts with the largest remainders, so the shown
 * parts add up to the shown total exactly. Ties go to the earlier part, so
 * the result is deterministic for a given order.
 *
 * @module repositories/reports/footing
 */
import Decimal from "decimal.js";
import { Money } from "../../core/money";

const CENT = new Decimal("0.01");

/** The precise value rounded once, half up, to the cent. */
export function toCents(value: Money, currency: string): Money {
  return new Money(value.amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString(), currency);
}

export interface FootedParts {
  total: Money;
  parts: Money[];
}

/** Rounds `parts` to cents using a supplied rounded total or their sum rounded once. */
export function footToTotal(
  parts: readonly Money[],
  currency: string,
  roundedTotal?: Money,
): FootedParts {
  const total = roundedTotal ?? toCents(
    parts.reduce((sum, part) => sum.add(part), Money.zero(currency)),
    currency,
  );
  const floors = parts.map((part) => part.amount.toDecimalPlaces(2, Decimal.ROUND_FLOOR));
  const floorSum = floors.reduce((sum, floor) => sum.add(floor), new Decimal(0));
  const residueCents = total.amount.minus(floorSum).div(CENT).toNumber();
  const byRemainder = parts
    .map((part, index) => ({ index, remainder: part.amount.minus(floors[index]) }))
    .sort((a, b) => b.remainder.comparedTo(a.remainder) || a.index - b.index);
  const bumped = new Set(byRemainder.slice(0, residueCents).map((entry) => entry.index));
  return {
    total,
    parts: floors.map((floor, index) => new Money((bumped.has(index) ? floor.add(CENT) : floor).toString(), currency)),
  };
}
