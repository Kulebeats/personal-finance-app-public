import type { MoneyDto } from "@shared/money";
import { sumMoneyValues } from "./money";

type Held = { currency: string; amount: MoneyDto | string | null };

/** One total per currency, in the order the rows first use it: amounts in different currencies are never added. */
export function totalsByCurrency(rows: readonly Held[]): Array<{ currency: string; total: number }> {
  return Array.from(new Set(rows.map((row) => row.currency))).map((currency) => ({
    currency,
    total: sumMoneyValues(
      rows.filter((row) => row.currency === currency).map((row) => row.amount),
    ).toNumber(),
  }));
}
