/**
 * Exact arithmetic for money values that are already exact, such as dated FX
 * products (NEW-13F).
 *
 * Money's add/divide/multiply round every result to Decimal's global 20
 * significant digits. A captured amount numeric(15,2) times a rate
 * numeric(30,12) has up to 45, so a 20-digit intermediate can move the cent:
 * USD 1000000.01 at 24.500099999999 is exactly ZMW 24500100.24499999999999,
 * which reads ZMW 24500100.24, but ZMW 24500100.25 after one 20-digit step.
 *
 * These helpers use an isolated Decimal clone; the global Decimal settings are
 * untouched. The results are unrounded Money: round once, at output
 * (Money.toString / toMoneyDto).
 */
import Decimal from "decimal.js";
import { Money } from "../money";

/** Enough for the product above plus any realistic number of addends. */
const Exact = Decimal.clone({ precision: 64, rounding: Decimal.ROUND_HALF_UP });

function exact(value: Money): Decimal {
  return new Exact(value.toFullString());
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new Error(`Exact money arithmetic across currencies (${a.currency}, ${b.currency})`);
  }
}

/** The exact product of a value and a decimal factor, such as an FX rate. */
export function exactProduct(value: Money, factor: string, currency: string): Money {
  return new Money(exact(value).times(new Exact(factor)), currency);
}

export function exactAdd(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return new Money(exact(a).plus(exact(b)), a.currency);
}

export function exactSubtract(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return new Money(exact(a).minus(exact(b)), a.currency);
}

export function exactSum(values: readonly Money[], currency: string): Money {
  return values.reduce((sum, value) => exactAdd(sum, value), Money.zero(currency));
}

/** A quotient to 64 significant digits, ample for one cents rounding. */
export function exactDivide(value: Money, divisor: number | string): Money {
  return new Money(exact(value).dividedBy(new Exact(divisor)), value.currency);
}
