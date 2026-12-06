import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";

export function formatSpendingMoney(
  money: MoneyDto | null | undefined,
  formatCurrency: (amount: `${number}`, currency: string) => string,
): string {
  if (
    !money ||
    !isCurrencyCode(money.currency) ||
    typeof money.amount !== "string" ||
    !/^-?\d+(?:\.\d+)?$/.test(money.amount)
  ) {
    return "Amount unavailable";
  }

  return formatCurrency(money.amount as `${number}`, money.currency);
}
