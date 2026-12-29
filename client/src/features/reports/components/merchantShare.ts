import Decimal from "decimal.js";
import { moneyValueToDecimal, type MoneyValue } from "@/lib/money";

const ShareDecimal = Decimal.clone({ precision: 48 });

export function formatMerchantShare(value: MoneyValue, total: MoneyValue): string {
  const amount = moneyValueToDecimal(value);
  const denominator = moneyValueToDecimal(total);
  if (!amount.isFinite() || amount.isZero() || !denominator.isFinite() || denominator.isZero()) return "0.0";
  const percent = new ShareDecimal(amount.toString()).times(100).div(denominator.toString());
  return percent.toFixed(1, Decimal.ROUND_HALF_UP);
}
