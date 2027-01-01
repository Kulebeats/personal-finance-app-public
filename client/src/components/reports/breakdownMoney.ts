import { isCurrencyCode } from "@shared/denomination";
import type { MoneyDto } from "@shared/money";

export type BreakdownMoney = MoneyDto & { amount: `${number}` };

export function readBreakdownMoney(money: unknown, reportCurrency: unknown): BreakdownMoney | null {
  if (!isCurrencyCode(reportCurrency) || !money || typeof money !== "object" ||
      !("currency" in money) || money.currency !== reportCurrency || !("amount" in money) ||
      typeof money.amount !== "string" || !/^-?\d+(?:\.\d{1,2})?$/.test(money.amount)) {
    return null;
  }
  return { amount: money.amount as `${number}`, currency: reportCurrency };
}

export function formatBreakdownMoney(money: BreakdownMoney | null | undefined): string {
  if (!money) return "Amount unavailable";
  return new Intl.NumberFormat("en-ZM", {
    style: "currency",
    currency: money.currency,
    maximumFractionDigits: 3,
  }).format(money.amount);
}
