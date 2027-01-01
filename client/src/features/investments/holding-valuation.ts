import type { Holding } from "@/hooks/useInvestments";
import { isZero } from "@/lib/money";
import type { MoneyDto } from "@shared/money";

type ExactMoney = MoneyDto & { amount: `${number}` };
export type InvestmentCurrencyFormatter = (
  amount: number | `${number}`, currency: string, maximumFractionDigits?: number,
) => string;

export function isValuationMoney(value: unknown): value is ExactMoney {
  if (!value || typeof value !== "object" || !("amount" in value) || !("currency" in value)) return false;
  return typeof value.amount === "string" && /^-?\d+(?:\.\d+)?$/.test(value.amount) &&
    typeof value.currency === "string" && value.currency.trim().length > 0;
}

export function holdingPrice(holding: Holding) {
  const value = { amount: holding.security?.currentPrice, currency: holding.security?.currency };
  return isValuationMoney(value) ? value : null;
}

export function holdingReturnPercent({ baseCurrency, currentValue, costBasisBase, gainLoss, gainLossPercent }: Holding): number | null {
  if (!isValuationMoney(currentValue) || !isValuationMoney(costBasisBase) ||
      costBasisBase.currency !== currentValue.currency ||
      (baseCurrency !== undefined && baseCurrency !== currentValue.currency) ||
      (gainLoss != null && (!isValuationMoney(gainLoss) || gainLoss.currency !== currentValue.currency))) return null;
  return !isZero(costBasisBase) &&
    typeof gainLossPercent === "number" && Number.isFinite(gainLossPercent) ? gainLossPercent : null;
}

export function formatValuationMoney(value: MoneyDto | number, fallbackCurrency: string, format: InvestmentCurrencyFormatter) {
  return typeof value === "number" ? format(value, fallbackCurrency)
    : format(value.amount as `${number}`, value.currency);
}
